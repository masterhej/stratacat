// BrandAgent JSWindowActorChild shell. Implementation lives in strictly
// acyclic child modules under actors/child/.

import { detectChallengeInDocument } from "resource:///modules/brandbrowser/core/BrandAgentChallenges.mjs";
import {
  agentContentLoadDecision,
  registerContentPolicy,
} from "resource:///modules/brandbrowser/actors/child/AgentContentPolicy.sys.mjs";
import { AgentRefStore } from "resource:///modules/brandbrowser/actors/child/AgentRefStore.sys.mjs";
import { AgentConsoleObserver } from "resource:///modules/brandbrowser/actors/child/AgentConsoleObserver.sys.mjs";
import { AgentDomSnapshotAndExtract } from "resource:///modules/brandbrowser/actors/child/AgentDomSnapshotAndExtract.sys.mjs";
import { AgentInputSynthesizer } from "resource:///modules/brandbrowser/actors/child/AgentInputSynthesizer.sys.mjs";
import { AgentEvalAndSecrets } from "resource:///modules/brandbrowser/actors/child/AgentEvalAndSecrets.sys.mjs";
import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { numberOrZero } from "resource:///modules/brandbrowser/actors/child/AgentDomSemantics.sys.mjs";

export { agentContentLoadDecision };

export class BrandAgentChild extends JSWindowActorChild {
  constructor() {
    super();
    this._timers = { setTimeout, clearTimeout };
    this._refStore = null;
    this._consoleObserver = null;
    this._domSnapshotAndExtract = null;
    this._inputSynthesizer = null;
    this._evalAndSecrets = null;
    this._heldMouseButtons = 0;
    this._heldModifierKeys = new Set();
    this._lastMouseX = null;
    this._lastMouseY = null;
    this._tip = null;
    this._pickerObserver = null;
    this._aborted = false;
    this._synthesizingDepth = 0;
    this._softYieldBound = null;
  }

  get _synthesizing() { return this._synthesizingDepth > 0; }
  set _synthesizing(v) {
    this._synthesizingDepth = v ? this._synthesizingDepth + 1 : Math.max(0, this._synthesizingDepth - 1);
  }

  withSynthesizing(fn) {
    this._synthesizingDepth++;
    try {
      return fn();
    } finally {
      this._synthesizingDepth = Math.max(0, this._synthesizingDepth - 1);
    }
  }

  get refStore() { return (this._refStore ??= new AgentRefStore(this)); }
  set refStore(v) { this._refStore = v; }
  get consoleObserver() { return (this._consoleObserver ??= new AgentConsoleObserver(this)); }
  set consoleObserver(v) { this._consoleObserver = v; }
  get domSnapshotAndExtract() { return (this._domSnapshotAndExtract ??= new AgentDomSnapshotAndExtract(this, this.refStore)); }
  set domSnapshotAndExtract(v) { this._domSnapshotAndExtract = v; }
  get inputSynthesizer() { return (this._inputSynthesizer ??= new AgentInputSynthesizer(this, this.refStore)); }
  set inputSynthesizer(v) { this._inputSynthesizer = v; }
  get evalAndSecrets() { return (this._evalAndSecrets ??= new AgentEvalAndSecrets(this, this.refStore, this.domSnapshotAndExtract)); }
  set evalAndSecrets(v) { this._evalAndSecrets = v; }

  get win() { return this.contentWindow ?? this.document?.defaultView ?? null; }
  get document() { return this.contentWindow?.document ?? super.document ?? null; }
  get innerWindowId() {
    return numberOrZero(this.manager?.innerWindowId ?? this.win?.windowGlobalChild?.innerWindowId ?? this.browsingContext?.id);
  }
  get principalOrigin() {
    try { return String(this.win?.document?.nodePrincipal?.origin ?? ""); } catch { return ""; }
  }

  // Compatibility accessors for the formerly actor-owned reference tables.
  get _refs() { return this.refStore.refs; }
  get _stableRefs() { return this.refStore.stableRefs; }
  get _elementIds() { return this.refStore.elementIds; }
  get _usedElementIndices() { return this.refStore.usedElementIndices; }
  get _nextLocalElementIndex() { return this.refStore.nextLocalElementIndex; }
  set _nextLocalElementIndex(v) { this.refStore.nextLocalElementIndex = v; }
  get _leaseEpoch() { return this.refStore.leaseEpoch; }
  set _leaseEpoch(v) { this.refStore.leaseEpoch = v; }

  handleEvent(event) {
    const owner = numberOrZero(this.browsingContext?.top?.agentJobOwnerId);
    if (!owner) {
      return;
    }
    registerContentPolicy();
    this._ensureConsoleCapture();
    if (event?.type === "DOMContentLoaded" && this.browsingContext &&
        this.browsingContext === this.browsingContext.top) {
      try {
        this.sendAsyncMessage("BrandAgent:DOMContentLoaded", {
          url: this.win?.document?.location?.href ?? "",
          title: this.win?.document?.title ?? "",
        });
      } catch {}
    }
  }

  receiveMessage(message) {
    const args = message.data ?? {};
    if (message.name === "BrandAgent:Abort") {
      this._handleAbort(args);
      return { outcome: "done" };
    }
    const allowHandoffRead =
      args.allowHandoffRead === true &&
      !args.scrollIntoView &&
      (message.name === "BrandAgent:InspectRef" || message.name === "BrandAgent:ProjectFrameBox");
    if (!allowHandoffRead && (!args.jobOwnerId || this.browsingContext?.top?.agentJobOwnerId !== args.jobOwnerId)) {
      return { outcome: "lease_revoked" };
    }
    this._aborted = false;
    if (!allowHandoffRead && (args.leaseEpoch || args.minElementIndex || args.jobOwnerId)) {
      this.refStore.ensureRefState(args.leaseEpoch, {
        minElementIndex: args.minElementIndex,
        jobOwnerId: args.jobOwnerId,
      });
    }
    registerContentPolicy();
    this._ensureConsoleCapture();
    if (message.name === "BrandAgent:LeaseActive") {
      if (args.softYield !== "off") this._attachSoftYield();
      else this._detachSoftYield();
      return { outcome: "done" };
    }
    const attachHighWater = value => {
      if (args.minElementIndex && value && typeof value === "object" && !Array.isArray(value)) {
        return { ...value, _nextElementIndex: this.refStore.nextLocalElementIndex };
      }
      return value;
    };
    const finish = result => (result && typeof result.then === "function"
      ? result.then(attachHighWater)
      : attachHighWater(result));
    switch (message.name) {
      case "BrandAgent:CaptureSnapshot": return finish(this.captureSnapshot(args));
      case "BrandAgent:CollectObserveSignals": return finish(this.collectObserveSignals(args));
      case "BrandAgent:ArmEffects": return finish(this.armEffects(args));
      case "BrandAgent:CollectEffects": return finish(this.collectEffects(args));
      case "BrandAgent:CollectNavigationEffects": return finish(this.collectNavigationEffects(args));
      case "BrandAgent:DisarmEffects": return this.disarmEffects();
      case "BrandAgent:ArmWaitWatch": return this.domSnapshotAndExtract.armWaitWatch(args);
      case "BrandAgent:DisarmWaitWatch": return this._domSnapshotAndExtract?.disarmWaitWatch(args?.watchId) ?? { outcome: "done" };
      case "BrandAgent:SetField": return finish(this.inputSynthesizer.setField(args));
      case "BrandAgent:ResolveUploadTarget": return finish(this.inputSynthesizer.resolveUploadTarget(args));
      case "BrandAgent:ExtractPage": return finish(this.extractPage(args));
      case "BrandAgent:CancelFetch": return this.cancelFetch(args);
      case "BrandAgent:FetchPage": return this.fetchPage(args);
      case "BrandAgent:SnapshotMetadata": return this.snapshotMetadata(args);
      case "BrandAgent:ArmPickerObserver": return this.armPickerObserver(args);
      case "BrandAgent:ClearPickerObserver": this.clearPickerObserver(args); return { outcome: "done" };
      case "BrandAgent:PrepareTarget": return finish(this.prepareTarget(args));
      case "BrandAgent:VerifyFrameHit": return finish(this.verifyFrameHit(args));
      case "BrandAgent:ProjectFrameBox": return this.projectFrameBox(args);
      case "BrandAgent:Click": return finish(this.click(args));
      case "BrandAgent:Hover": return finish(this.hover(args));
      case "BrandAgent:Drag": return finish(this.drag(args));
      case "BrandAgent:Scroll": return finish(this.scroll(args));
      case "BrandAgent:Fill": return finish(this.fill(args));
      case "BrandAgent:PressSequentially": return finish(this.pressSequentially(args));
      case "BrandAgent:InsertText": return finish(this.insertText(args));
      case "BrandAgent:PressKey": return finish(this.pressKey(args));
      case "BrandAgent:SelectOption": return finish(this.selectOption(args));
      case "BrandAgent:DirectUpload": return this.directUpload(args);
      case "BrandAgent:InspectRef": return this.inspectRef(args);
      case "BrandAgent:PageState": return this.pageState(args);
      case "BrandAgent:DetectChallenge": return { outcome: "ready", challenge: detectChallengeInDocument(this.win?.document) };
      case "BrandAgent:MatchSelector": return finish(this.matchSelector(args));
      case "BrandAgent:FindElements": return finish(this.findElements(args));
      case "BrandAgent:ScrollDimensions": return this.scrollDimensions(args);
      case "BrandAgent:EvaluateScript": return this.evaluateScript(args);
      case "BrandAgent:InspectSecretTarget": return this.inspectSecretTarget(args);
      case "BrandAgent:FillSecretValue": return this.fillSecretValue(args);
      case "BrandAgent:BindFrameElement": return finish(this.bindFrameElement(args));
      case "BrandAgent:ReleaseInput": return this.releaseInput(args);
      default: return undefined;
    }
  }

  _ensureConsoleCapture() { return this.consoleObserver.ensure(); }
  _teardownConsoleCapture() { return this.consoleObserver.dispose(); }
  _refFor(...args) { return this.refStore.refFor(...args); }
  resolveRef(...args) { return this.refStore.resolveRef(...args); }
  lookupRef(...args) { return this.refStore.lookupRef(...args); }
  _mintOnDemandRef(...args) { return this.refStore.mintOnDemandRef(...args); }
  _walkElements(...args) { return this.domSnapshotAndExtract._walkElements(...args); }
  _serializeElement(...args) { return this.domSnapshotAndExtract._serializeElement(...args); }
  captureSnapshot(args) { return this.domSnapshotAndExtract.captureSnapshot(args); }
  collectObserveSignals(args) { return this.domSnapshotAndExtract.collectObserveSignals(args); }
  armEffects(args) { return this.domSnapshotAndExtract.armEffects(args); }
  collectEffects(args) { return this.domSnapshotAndExtract.collectEffects(args); }
  collectNavigationEffects(args) { return this.domSnapshotAndExtract.collectNavigationEffects(args); }
  disarmEffects() { return this._domSnapshotAndExtract?.disarmEffects() ?? { outcome: "done" }; }
  extractPage(args) { return this.domSnapshotAndExtract.extractPage(args); }
  fetchPage(args) { return this.domSnapshotAndExtract.fetchPage(args); }
  cancelFetch(args) { return this.domSnapshotAndExtract.cancelFetch(args); }
  snapshotMetadata(args) { return this.domSnapshotAndExtract.snapshotMetadata(args); }
  inspectRef(args) { return this.domSnapshotAndExtract.inspectRef(args); }
  pageState(args) { return this.domSnapshotAndExtract.pageState(args); }
  findElements(args) { return this.domSnapshotAndExtract.findElements(args); }
  bindFrameElement(args) { return this.domSnapshotAndExtract.bindFrameElement(args); }
  matchSelector(args) { return this.domSnapshotAndExtract.matchSelector(args); }
  scrollDimensions(args) { return this.domSnapshotAndExtract.scrollDimensions(args); }

  _nextFrame(...args) { return this.inputSynthesizer._nextFrame(...args); }
  scrollElementIntoView(...args) { return this.inputSynthesizer.scrollElementIntoView(...args); }
  prepareTarget(args) { return this.inputSynthesizer.prepareTarget(args); }
  occlusionDetail(...args) { return this.inputSynthesizer.occlusionDetail(...args); }
  projectFrameBox(args) { return this.inputSynthesizer.projectFrameBox(args); }
  verifyFrameHit(args) { return this.inputSynthesizer.verifyFrameHit(args); }
  armPickerObserver(args) { return this.inputSynthesizer.armPickerObserver(args); }
  clearPickerObserver(args) { return this.inputSynthesizer.clearPickerObserver(args); }
  click(args) { return this.inputSynthesizer.click(args); }
  hover(args) { return this.inputSynthesizer.hover(args); }
  drag(args) { return this.inputSynthesizer.drag(args); }
  scroll(args) { return this.inputSynthesizer.scroll(args); }
  fill(args) { return this.inputSynthesizer.fill(args); }
  pressSequentially(args) { return this.inputSynthesizer.pressSequentially(args); }
  insertText(args) { return this.inputSynthesizer.insertText(args); }
  pressKey(args) { return this.inputSynthesizer.pressKey(args); }
  selectOption(args) { return this.inputSynthesizer.selectOption(args); }
  directUpload(args) { return this.inputSynthesizer.directUpload(args); }
  setInputFiles(args) { return this.inputSynthesizer.setInputFiles(args); }
  releaseInput(args) { return this.inputSynthesizer.releaseInput(args); }
  _mouseData(...args) { return this.inputSynthesizer._mouseData(...args); }
  _synthesizeMouse(...args) { return this.inputSynthesizer._synthesizeMouse(...args); }
  _releaseModifiers(...args) { return this.inputSynthesizer._releaseModifiers(...args); }
  _modifierState(...args) { return this.inputSynthesizer._modifierState(...args); }
  _dispatchKey(...args) { return this.inputSynthesizer._dispatchKey(...args); }
  _keyboardEvent(...args) { return this.inputSynthesizer._keyboardEvent(...args); }
  _focusEditable(...args) { return this.inputSynthesizer._focusEditable(...args); }

  get _textInputProcessor() {
    return this._textInputProcessorOverride ?? ((...args) => this.inputSynthesizer._textInputProcessor(...args));
  }
  set _textInputProcessor(fn) { this._textInputProcessorOverride = fn; }

  evaluateScript(args) { return this.evalAndSecrets.evaluateScript(args); }
  inspectSecretTarget(args) { return this.evalAndSecrets.inspectSecretTarget(args); }
  fillSecretValue(args) { return this.evalAndSecrets.fillSecretValue(args); }

  _handleAbort(args = {}) {
    this._aborted = true;
    this._detachSoftYield();
    try { this.disarmEffects(); } catch {}
    try { this._domSnapshotAndExtract?.disarmWaitWatch(); } catch {}
    try { this._domSnapshotAndExtract?.abortAllFetches(); } catch {}
    try { this._teardownConsoleCapture(); } catch {}
    try { this._inputSynthesizer?.releaseInput({ onlyAgentHeld: true, noSyntheticClick: true, ...args }); } catch {}
  }

  _attachSoftYield() {
    const win = this.win;
    if (!win || this._softYieldBound) return;
    const handler = event => {
      if (!event?.isTrusted || this._synthesizing || this._aborted) return;
      if (!numberOrZero(this.browsingContext?.top?.agentJobOwnerId)) return;
      this._aborted = true;
      this._detachSoftYield();
      try {
        this.sendAsyncMessage("BrandAgent:HumanInput", {
          type: String(event.type || "input"),
          leaseEpoch: this._leaseEpoch,
        });
      } catch {}
    };
    const types = ["pointerdown", "mousedown", "keydown", "touchstart", "compositionstart"];
    for (const t of types) {
      try { win.addEventListener(t, handler, { capture: true, passive: true }); } catch {}
    }
    this._softYieldBound = { win, handler, types };
  }

  _detachSoftYield() {
    const bound = this._softYieldBound;
    this._softYieldBound = null;
    if (!bound) return;
    for (const t of bound.types) {
      try { bound.win.removeEventListener(t, bound.handler, { capture: true }); } catch {}
    }
  }

  didDestroy() {
    this._aborted = true;
    this._detachSoftYield();
    try { this.disarmEffects(); } catch {}
    try { this._domSnapshotAndExtract?.disarmWaitWatch(); } catch {}
    try { this._domSnapshotAndExtract?.abortAllFetches(); } catch {}
    try { this._inputSynthesizer?.dispose(); } catch {}
    try { this._consoleObserver?.dispose(); } catch {}
    try { this._refStore?.dispose(); } catch {}
  }
}
