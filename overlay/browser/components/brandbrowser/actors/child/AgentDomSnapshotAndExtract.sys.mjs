// Snapshot, extraction, fetch, and selector/query operations for BrandAgent content actors.

import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  isOriginAllowed,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";
import { detectChallengeInDocument } from "resource:///modules/brandbrowser/core/BrandAgentChallenges.mjs";
import { formatBlockAttribution } from "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs";
import {
  cleanExtractedMarkdown,
  formatRedactedMarker,
  sliceExtractText,
} from "resource:///modules/brandbrowser/core/BrandAgentSnapshot.mjs";
import {
  accessibleName,
  clamp,
  compactText,
  describeElement,
  elementBox,
  explicitRole,
  fileInput,
  findDeepestTextMatches,
  hasVisibleBox,
  hidesSubtree,
  inferredRole,
  inputValue,
  isEditableElement,
  isElementVisible,
  isInteractiveElement,
  isSensitiveField,
  labelsFor,
  numberOrZero,
  outboundValue,
  readableMarkdown,
  safeVisibleText,
  sensitiveKindFor,
} from "resource:///modules/brandbrowser/actors/child/AgentDomSemantics.sys.mjs";
import { AgentRefStore } from "resource:///modules/brandbrowser/actors/child/AgentRefStore.sys.mjs";

function timerSetTimeout(fn, ms) {
  const impl = globalThis.setTimeout;
  if (typeof impl === "function") {
    return impl(fn, ms);
  }
  throw new Error("setTimeout is unavailable");
}

function timerClearTimeout(id) {
  globalThis.clearTimeout?.(id);
}

export const UNSAFE_PROP_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function extractStructuredData(doc, root, maxChars) {
  const jsonLd = [];
  const meta = Object.create(null);
  const microdata = [];
  let remaining = Math.max(1, maxChars);
  const take = value => {
    const text = String(value ?? "").slice(0, remaining);
    remaining = Math.max(0, remaining - Math.max(1, text.length));
    return text;
  };
  const setSafe = (target, rawKey, rawVal) => {
    const safeKey = take(rawKey);
    if (!safeKey || UNSAFE_PROP_KEYS.has(safeKey)) {
      return;
    }
    Object.defineProperty(target, safeKey, {
      value: take(rawVal),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  };
  try {
    for (const script of Array.from(doc?.querySelectorAll?.('script[type="application/ld+json"]') ?? [])) {
      if (!remaining) break;
      const raw = String(script.textContent ?? "").trim();
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw);
        const serialized = JSON.stringify(parsed);
        if (serialized.length <= remaining) {
          remaining -= serialized.length;
          jsonLd.push(parsed);
        } else {
          jsonLd.push({ truncated: true, preview: take(serialized) });
        }
      } catch {
        jsonLd.push({ raw: take(raw) });
      }
    }
  } catch {}
  try {
    for (const el of Array.from(doc?.querySelectorAll?.('meta[property^="og:"], meta[name^="twitter:"], meta[name="description"]') ?? [])) {
      if (!remaining) break;
      const key = el.getAttribute("property") || el.getAttribute("name");
      const content = el.getAttribute("content");
      if (key && content) {
        setSafe(meta, key, content);
      }
    }
    const canonical = doc?.querySelector?.('link[rel="canonical"]')?.getAttribute?.("href");
    if (canonical && remaining) {
      setSafe(meta, "canonical", canonical);
    }
  } catch {}
  try {
    for (const scope of Array.from((root ?? doc)?.querySelectorAll?.("[itemscope][itemtype]") ?? [])) {
      if (!remaining) break;
      const props = Object.create(null);
      const item = { type: take(scope.getAttribute("itemtype")), props };
      for (const prop of Array.from(scope.querySelectorAll?.("[itemprop]") ?? [])) {
        if (!remaining) break;
        const propName = prop.getAttribute("itemprop");
        const val = prop.getAttribute("content") ?? prop.getAttribute("href") ?? safeVisibleText(prop, 4096);
        if (propName) {
          setSafe(props, propName, compactText(val, 240));
        }
      }
      microdata.push({ type: item.type, props: { ...props } });
    }
  } catch {}
  return {
    data: { json_ld: jsonLd, meta: { ...meta }, microdata },
    truncated: remaining === 0,
  };
}

export class AgentDomSnapshotAndExtract {
  constructor(actor, refStore = null) {
    this.actor = actor;
    this.refStore = refStore ?? actor.refStore ?? new AgentRefStore(actor);
    this.activeFetches = new Map();
    this._nextFetchId = 1;
  }

  get win() { return this.actor.win; }
  get document() { return this.actor.document; }
  get browsingContext() { return this.actor.browsingContext; }
  get innerWindowId() { return this.actor.innerWindowId; }
  get principalOrigin() { return this.actor.principalOrigin; }
  get _refs() { return this.refStore.refs; }
  get _stableRefs() { return this.refStore.stableRefs; }
  get _elementIds() { return this.refStore.elementIds; }
  get _usedElementIndices() { return this.refStore.usedElementIndices; }
  get _nextLocalElementIndex() { return this.refStore.nextLocalElementIndex; }
  set _nextLocalElementIndex(value) { this.refStore.nextLocalElementIndex = value; }
  get _leaseEpoch() { return this.refStore.leaseEpoch; }
  set _leaseEpoch(value) { this.refStore.leaseEpoch = value; }

  ensureRefState(leaseEpoch = 0) { return this.refStore.ensureRefState(leaseEpoch); }
  _refFor(...args) { return this.refStore.refFor(...args); }
  resolveRef(...args) {
    return typeof this.actor.resolveRef === "function"
      ? this.actor.resolveRef(...args)
      : this.refStore.resolveRef(...args);
  }
  lookupRef(...args) {
    return typeof this.actor.lookupRef === "function"
      ? this.actor.lookupRef(...args)
      : this.refStore.lookupRef(...args);
  }
  _mintOnDemandRef(...args) {
    return typeof this.actor._mintOnDemandRef === "function"
      ? this.actor._mintOnDemandRef(...args)
      : this.refStore.mintOnDemandRef(...args);
  }

  extractPage({
    scope_ref,
    expectedSnapshotGen = 0,
    leaseEpoch = 0,
    mode = "markdown",
    max_chars = 20000,
    offset = 0,
    cursor = null,
    mode_budgets = null,
  } = {}) {
    this.ensureRefState(leaseEpoch);
    const doc = this.win?.document;
    const root = scope_ref
      ? this.resolveRef(scope_ref, { expectedSnapshotGen, leaseEpoch }).element
      : doc?.body ?? doc?.documentElement;
    if (!root) {
      return { outcome: scope_ref ? "stale_ref" : "navigated" };
    }
    const cookieNames = [];
    try {
      for (const pair of String(doc.cookie ?? "").split(";")) {
        const separator = pair.indexOf("=");
        if (separator > 0) {
          const name = pair.slice(0, separator).trim();
          if (name) {
            cookieNames.push(name);
          }
        }
      }
    } catch {
      // Sandboxed documents may have no cookie access.
    }
    const result = {
      outcome: "done",
      url: doc.location.href,
      title: doc.title,
      cookie_names: [...new Set(cookieNames)],
    };
    const refs = this.refStore.liveRefsByElement(expectedSnapshotGen);

    const requestedMaxChars = Number.isInteger(max_chars) && max_chars >= 1 ? max_chars : 20000;
    const requestedCursor = Number.isInteger(cursor) && cursor >= 0
      ? cursor
      : (Number.isInteger(offset) && offset >= 0 ? offset : 0);
    const defaultModes = ["markdown", "text", "links", "forms", "tables"];
    const validModes = ["markdown", "text", "links", "forms", "tables", "structured"];
    const modes = mode === "all"
      ? defaultModes
      : [validModes.includes(mode) ? mode : "markdown"];

    const perModeLimit = kind => {
      if (mode === "all" && mode_budgets && Number.isInteger(mode_budgets[kind]) && mode_budgets[kind] >= 1) {
        return mode_budgets[kind];
      }
      return Math.max(1, Math.floor(requestedMaxChars / modes.length));
    };

    const MAX_CAPTURE_CEILING = 500000;
    let anyTruncated = false;
    let totalChars = 0;
    let nextCursor = null;

    const sliceSingleTextualMode = (full, kind) => {
      const useCursor = mode === kind ? requestedCursor : 0;
      const sliced = sliceExtractText(full, { maxChars: perModeLimit(kind), offset: useCursor });
      totalChars += sliced.total_chars;
      if (sliced.truncated || String(full).length >= MAX_CAPTURE_CEILING) {
        anyTruncated = true;
        if (mode === kind && sliced.next_offset != null) {
          nextCursor = sliced.next_offset;
        }
      }
      return sliced.text;
    };

    const entriesWithinBudget = (entries, limit) => {
      const fullSerializedLength = JSON.stringify(entries).length;
      totalChars += fullSerializedLength;
      const kept = [];
      let used = 2; // [] 
      let truncated = false;
      for (const entry of entries) {
        const entryBytes = JSON.stringify(entry).length + (kept.length ? 1 : 0);
        if (used + entryBytes > limit) {
          truncated = true;
          break;
        }
        kept.push(entry);
        used += entryBytes;
      }
      if (truncated || kept.length !== entries.length) {
        anyTruncated = true;
      }
      return kept;
    };

    for (const kind of modes) {
      const limit = perModeLimit(kind);
      if (kind === "text") {
        const full = safeVisibleText(root, MAX_CAPTURE_CEILING);
        result.text = sliceSingleTextualMode(full, "text");
        continue;
      }
      if (kind === "markdown") {
        const rawMd = readableMarkdown(root, refs, MAX_CAPTURE_CEILING);
        const cleaned = cleanExtractedMarkdown(rawMd);
        result.markdown = sliceSingleTextualMode(cleaned, "markdown");
        continue;
      }
      if (kind === "structured") {
        const fullExtracted = extractStructuredData(doc, root, MAX_CAPTURE_CEILING);
        const fullLength = JSON.stringify(fullExtracted.data).length;
        totalChars += fullLength;
        const extracted = fullLength <= limit
          ? fullExtracted
          : extractStructuredData(doc, root, limit);
        result.structured = extracted.data;
        if (fullLength > limit || extracted.truncated) {
          anyTruncated = true;
        }
        continue;
      }

      const selector = { links: "a[href]", forms: "input,textarea,select,button", tables: "table" }[kind];
      const fullEntries = [];
      const matches = doc.createTreeWalker(root, this.win.NodeFilter.SHOW_ELEMENT);
      for (let el = root; el; el = matches.nextNode()) {
        if (!el.matches?.(selector) || !isElementVisible(el)) {
          continue;
        }
        if (kind === "links") {
          fullEntries.push({ text: safeVisibleText(el, 4096) || accessibleName(el), href: String(el.href ?? "") });
        } else if (kind === "forms") {
          const field = {
            ref: refs.get(el) ?? null,
            tag: el.localName,
            label: accessibleName(el),
            type: String(el.type ?? ""),
            name: String(el.name ?? ""),
            value: outboundValue(el),
            checked: !!el.checked,
            options: Array.from(el.options ?? [], option => ({
              label: String(option.label ?? ""),
              value: String(option.value ?? ""),
              selected: !!option.selected,
            })),
          };
          if (fileInput(el)) {
            field.files = Array.from(el.files ?? [], f => String(f.name ?? "")).filter(Boolean);
          }
          fullEntries.push(field);
        } else {
          fullEntries.push({
            caption: safeVisibleText(el.caption, 4096),
            rows: Array.from(el.rows ?? [], row => Array.from(row.cells ?? [], cell => safeVisibleText(cell, 4096))),
          });
        }
      }
      result[kind] = entriesWithinBudget(fullEntries, limit);
    }

    result.total_chars = totalChars;
    result.truncated = anyTruncated;
    result.cursor = requestedCursor;
    if (nextCursor != null) {
      result.next_offset = nextCursor;
      result.next_cursor = nextCursor;
    }
    return result;
  }

  async fetchPage({ url, method = "GET", headers = {}, body, cache = "default",
    response_type = "text", format = "extracted", mode = null, max_bytes = 262144,
    max_chars = 20000, cursor = 0, timeout_ms = null, request_id = null,
    allowedOrigins, expiresAt, userContextId }) {
    if (!isOriginAllowed(url, allowedOrigins) || !/^https?:\/\//iu.test(url)) {
      const blocked = formatBlockAttribution({ url, stage: "fetch" });
      return { outcome: "blocked", ...blocked, blocked };
    }
    const win = this.win;
    const attrs = win?.document?.nodePrincipal?.originAttributes;
    if (!attrs || attrs.userContextId !== userContextId || attrs.privateBrowsingId || Date.now() >= expiresAt) {
      return { outcome: "lease_revoked" };
    }
    const AbortCtor = win?.AbortController ?? globalThis.AbortController;
    if (typeof AbortCtor !== "function") {
      return { outcome: "fetch_failed", detail: "AbortController is unavailable" };
    }
    const controller = new AbortCtor();
    const requestKey = String(request_id ?? `fetch-${this._nextFetchId++}`);
    this.activeFetches.set(requestKey, controller);
    const maxBudget = Math.max(1, expiresAt - Date.now());
    const effectiveTimeout = timeout_ms != null
      ? Math.max(1, Math.min(maxBudget, Number(timeout_ms) || maxBudget))
      : maxBudget;
    const setTimer = this.actor?._timers?.setTimeout ?? setTimeout;
    const clearTimer = this.actor?._timers?.clearTimeout ?? clearTimeout;
    const timer = setTimer(() => controller.abort(), effectiveTimeout);
    try {
      // Construct the request in this content global. Gecko supplies its principal,
      // origin attributes, cache partition, and cookie jar.
      const response = await win.fetch(url, {
        method, headers: Object.entries(headers), body, cache, credentials: "include",
        mode: "cors", redirect: "manual", signal: controller.signal,
      });
      if (response.type === "opaqueredirect" || response.redirected ||
          [301, 302, 303, 307, 308].includes(response.status) ||
          !isOriginAllowed(response.url, allowedOrigins) || !/^https?:\/\//iu.test(response.url)) {
        let targetUrl = response.url || url;
        const loc = response.headers?.get?.("location");
        if (loc) {
          try {
            targetUrl = new URL(loc, url).href;
          } catch {
            targetUrl = loc;
          }
        }
        const isRedirect = response.type === "opaqueredirect" || response.redirected ||
          [301, 302, 303, 307, 308].includes(response.status);
        const stage = isRedirect ? "redirect" : "fetch";
        const reason = response.type === "opaqueredirect" && !loc ? "redirect_blocked" : null;
        const blocked = formatBlockAttribution({ url: targetUrl, reason, stage });
        return { outcome: "blocked", ...blocked, blocked };
      }
      const headerList = response.headers ? [...response.headers] : [];
      const contentType = response.headers?.get?.("content-type") ??
        headerList.find(([name]) => /^content-type$/iu.test(name))?.[1] ?? "";
      const result = {
        outcome: "done", status: response.status, status_text: response.statusText, ok: response.ok,
        url: response.url, content_type: contentType,
        headers: Object.fromEntries(headerList.filter(([name]) =>
          !/^set-cookie2?$/iu.test(name))), body: null, json: null, truncated: false,
        request_id: requestKey,
      };
      if (response_type === "headers_only" || !response.body) {
        return result;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const chunks = [];
      const byteCap = clamp(max_bytes, 1, 2097152);
      let capturedBytes = 0;
      let hitByteCap = false;
      try {
        while (capturedBytes < byteCap) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (!value?.byteLength) {
            continue;
          }
          const allowance = byteCap - capturedBytes;
          const slice = value.subarray(0, Math.min(value.byteLength, allowance));
          chunks.push(decoder.decode(slice, { stream: true }));
          capturedBytes += slice.byteLength;
          if (value.byteLength > slice.byteLength) {
            hitByteCap = true;
            try {
              await reader.cancel();
            } catch {}
            break;
          }
        }
        if (!hitByteCap && capturedBytes >= byteCap) {
          const probe = await reader.read();
          if (!probe.done) {
            hitByteCap = true;
          }
          try {
            await reader.cancel();
          } catch {}
        }
      } finally {
        chunks.push(decoder.decode());
      }
      const fullBody = chunks.join("");
      result.truncated = Boolean(hitByteCap);
      result.bytes_captured = capturedBytes;

      const charCap = Number.isInteger(max_chars) && max_chars >= 1 ? max_chars : 20000;
      const startCursor = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
      const pageText = text => {
        const sliced = sliceExtractText(text, { maxChars: charCap, offset: startCursor });
        result.total_chars = sliced.total_chars;
        result.cursor = startCursor;
        if (sliced.truncated) {
          result.truncated = true;
          result.next_cursor = sliced.next_offset;
        }
        return sliced.text;
      };

      if ((response_type === "json" || /\bjson\b/iu.test(contentType)) && !result.truncated && startCursor === 0) {
        try {
          result.json = JSON.parse(fullBody);
        } catch {
          if (response_type === "json") {
            result.outcome = "invalid_json";
          }
        }
      }

      const requestedFormat = format === "raw" || mode === "raw" ? "raw" : "extracted";
      if (requestedFormat === "raw" || !/\bhtml\b/iu.test(contentType)) {
        result.format = "raw";
        result.body = pageText(fullBody);
        return result;
      }

      result.format = "extracted";
      const extracted = this._extractFetchedHtml(fullBody, mode || "markdown", win);
      result.extraction_mode = extracted.mode;
      if (extracted.mode === "all") {
        const capArray = (items, budget) => {
          if (!Array.isArray(items)) return items;
          const out = [];
          let used = 2;
          for (const item of items) {
            const len = JSON.stringify(item).length + 1;
            if (used + len > budget && out.length > 0) {
              result.truncated = true;
              break;
            }
            out.push(item);
            used += len;
          }
          return out;
        };
        if (typeof extracted.modes.markdown === "string") {
          result.markdown = pageText(extracted.modes.markdown);
        }
        if (typeof extracted.modes.text === "string") {
          const textSlice = sliceExtractText(extracted.modes.text, { maxChars: charCap, offset: startCursor });
          result.text = textSlice.text;
          if (textSlice.truncated) {
            result.truncated = true;
          }
        }
        for (const key of ["links", "forms", "tables", "structured"]) {
          if (extracted.modes[key] !== undefined) {
            result[key] = Array.isArray(extracted.modes[key])
              ? capArray(extracted.modes[key], charCap)
              : extracted.modes[key];
          }
        }
        result.body = result.markdown ?? result.text ?? null;
      } else if (extracted.mode === "markdown" || extracted.mode === "text") {
        const text = extracted.modes[extracted.mode] ?? "";
        result[extracted.mode] = pageText(text);
        result.body = result[extracted.mode];
      } else {
        result[extracted.mode] = extracted.modes[extracted.mode];
        result.body = null;
      }
      return result;
    } catch (error) {
      return { outcome: controller.signal.aborted ? "timeout" : "fetch_failed", detail: error.message };
    } finally {
      clearTimer?.(timer);
      controller.abort();
      if (this.activeFetches.get(requestKey) === controller) {
        this.activeFetches.delete(requestKey);
      }
    }
  }

  _extractFetchedHtml(html, mode, win) {
    const requested = ["markdown", "text", "links", "forms", "tables", "structured", "all"].includes(mode)
      ? mode
      : "markdown";
    let doc = null;
    try {
      doc = typeof win?.DOMParser === "function"
        ? new win.DOMParser().parseFromString(String(html ?? ""), "text/html")
        : null;
    } catch {
      doc = null;
    }
    const decodeEntities = text => String(text ?? "")
      .replace(/&nbsp;/giu, " ")
      .replace(/&amp;/giu, "&")
      .replace(/&lt;/giu, "<")
      .replace(/&gt;/giu, ">")
      .replace(/&quot;/giu, '"')
      .replace(/&#39;|&apos;/giu, "'");
    const fallbackText = decodeEntities(String(html ?? "")
      .replace(/<script\b[\s\S]*?<\/script>/giu, " ")
      .replace(/<style\b[\s\S]*?<\/style>/giu, " ")
      .replace(/<noscript\b[\s\S]*?<\/noscript>/giu, " ")
      .replace(/<br\s*\/?\s*>/giu, "\n")
      .replace(/<\/(?:p|div|li|h[1-6]|tr|table|section|article)>/giu, "\n")
      .replace(/<[^>]+>/gu, " "))
      .replace(/[ \t]+/gu, " ")
      .replace(/\n\s+/gu, "\n")
      .replace(/\n{3,}/gu, "\n\n")
      .trim();

    const root = doc?.body ?? doc?.documentElement ?? null;
    const text = root ? safeVisibleText(root, 500000) : fallbackText;
    const markdown = root ? cleanExtractedMarkdown(readableMarkdown(root, new WeakMap(), 500000)) : text;
    const links = [];
    const forms = [];
    const tables = [];
    if (root?.querySelectorAll) {
      for (const el of Array.from(root.querySelectorAll("a[href]") ?? [])) {
        links.push({ text: safeVisibleText(el, 4096) || accessibleName(el), href: String(el.href ?? el.getAttribute?.("href") ?? "") });
      }
      for (const el of Array.from(root.querySelectorAll("input,textarea,select,button") ?? [])) {
        forms.push({
          tag: el.localName,
          label: accessibleName(el),
          type: String(el.type ?? el.getAttribute?.("type") ?? ""),
          name: String(el.name ?? el.getAttribute?.("name") ?? ""),
          value: outboundValue(el),
          checked: !!el.checked,
        });
      }
      for (const table of Array.from(root.querySelectorAll("table") ?? [])) {
        tables.push({
          caption: safeVisibleText(table.caption, 4096),
          rows: Array.from(table.rows ?? [], row => Array.from(row.cells ?? [], cell => safeVisibleText(cell, 4096))),
        });
      }
    } else {
      for (const match of String(html ?? "").matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu)) {
        links.push({ text: decodeEntities(match[2].replace(/<[^>]+>/gu, " ")).replace(/\s+/gu, " ").trim(), href: match[1] });
      }
    }
    const structured = doc ? extractStructuredData(doc, root, 500000).data : { json_ld: [], meta: {}, microdata: [] };
    const modes = { markdown, text, links, forms, tables, structured };
    return requested === "all" ? { mode: "all", modes } : { mode: requested, modes };
  }

  snapshotMetadata() {
    const win = this.win;
    return {
      url: win.document.location.href,
      title: win.document.title,
      viewport: {
        width: win.innerWidth,
        height: win.innerHeight,
        scroll_x: win.scrollX,
        scroll_y: win.scrollY,
        device_pixel_ratio: win.devicePixelRatio,
      },
    };
  }

  async captureSnapshot({
    frameIndex = 0,
    firstElementIndex = 1,
    snapshotGen = 1,
    previousGen = 0,
    leaseEpoch = 0,
    scopeRef = null,
    interactive_only = false,
    interactiveOnly = interactive_only,
    maxNodes = 2400,
    maxDepth = 16,
  } = {}) {
    this.ensureRefState(leaseEpoch);
    const win = this.win;
    const document = win?.document ?? this.document;
    if (!document) {
      return {
        url: "about:blank",
        title: "",
        tree: null,
        refs_count: 0,
        nodes_visited: 0,
        frames: [],
        truncated: false,
      };
    }
    const root = scopeRef
      ? this.resolveRef(scopeRef, { expectedSnapshotGen: previousGen, leaseEpoch }).element
      : document.documentElement;
    if (scopeRef && (!root || !isElementVisible(root))) {
      return { outcome: "stale_ref" };
    }
    // Generation zero is the read-only screenshot annotation pass.
    // Stable WeakRef bindings in _stableRefs persist across snapshots until the
    // element detaches, the document navigates, or leaseEpoch changes (#21).
    const refs = snapshotGen ? new Map() : null;
    if (refs) {
      for (const gen of this._refs.keys()) {
        if (gen !== previousGen) {
          this._refs.delete(gen);
        }
      }
      this._refs.set(snapshotGen, refs);
    }
    const state = {
      scopeElement: scopeRef ? root : null,
      nextElementIndex: Math.max(this._nextLocalElementIndex, Number(firstElementIndex) || 1),
      nodes: 0,
      refs,
      leaseEpoch: numberOrZero(leaseEpoch || this._leaseEpoch),
      maxNodes,
      maxDepth: Math.max(1, Number(maxDepth) || 16),
      truncated: maxNodes === 0,
      frames: [],
      frameOrdinal: 0,
    };
    const serializeChildren = (node, depth) => {
      const children = [];
      if (!node || state.nodes >= state.maxNodes) {
        state.truncated ||= state.nodes >= state.maxNodes;
        return children;
      }
      const pushNodes = (list) => {
        for (const child of Array.from(list ?? [])) {
          if (state.nodes >= state.maxNodes) {
            state.truncated = true;
            break;
          }
          const serialized = this._serializeElement(child, depth, {
            frameIndex,
            snapshotGen,
            interactiveOnly,
            state,
            serializeChildren,
          });
          if (serialized) {
            children.push(serialized);
          }
        }
      };
      if (node.shadowRoot?.mode === "open") {
        pushNodes(node.shadowRoot.children);
      }
      pushNodes(node.children);
      return children;
    };

    const roots = [];
    if (root && maxNodes > 0) {
      const serialized = this._serializeElement(root, 0, {
        frameIndex,
        snapshotGen,
        interactiveOnly,
        state,
        serializeChildren,
      });
      if (serialized) {
        roots.push(serialized);
      }
    }

    const challenge = detectChallengeInDocument(document);
    return {
      ...this.snapshotMetadata(),
      ready_state: document.readyState,
      tree: scopeRef ? roots[0] ?? null : {
        role: "document",
        name: document.title ?? "",
        children: roots,
      },
      refs_count: refs?.size ?? 0,
      nodes_visited: state.nodes,
      frames: state.frames,
      truncated: state.truncated,
      ...(challenge ? { challenge } : {}),
      browsing_context_id: this.browsingContext.id,
      inner_window_id: this.innerWindowId,
      principal_origin: this.principalOrigin,
    };
  }

  _serializeElement(element, depth, context) {
    const { frameIndex, snapshotGen, interactiveOnly, state, serializeChildren } = context;
    if (!element || element.nodeType != 1 || depth > state.maxDepth) {
      if (depth > state.maxDepth) {
        state.truncated = true;
      }
      return null;
    }
    const tag = element.localName?.toLowerCase() ?? "";
    if (["script", "style", "noscript", "template", "meta", "link", "base"].includes(tag)) {
      return null;
    }
    state.nodes++;
    const style = element.ownerDocument.defaultView.getComputedStyle(element);
    if (hidesSubtree(element, style)) {
      return null;
    }
    const children = serializeChildren(element, depth + 1);
    const box = elementBox(element);
    if (!hasVisibleBox(style, box)) {
      return children.length ? { role: "group", name: "", children, depth } : null;
    }
    const role = inferredRole(element);
    const interactive = isInteractiveElement(element);
    const isFrame = tag === "iframe" || tag === "frame";
    const sensitiveKind = sensitiveKindFor(element);
    const text = sensitiveKind
      ? ""
      : compactText(
          !element.childElementCount || interactive || explicitRole(element) || ["button", "a", "summary", "option", "label"].includes(tag)
            ? safeVisibleText(element, 8192)
            : "",
        );
    const meaningful =
      interactive || text || role !== "generic" ||
      explicitRole(element) ||
      ["form", "img", "input", "select", "textarea", "iframe", "frame", "details", "label"].includes(tag) ||
      children.length > 0;
    if (!meaningful && element !== state.scopeElement) {
      return children.length
        ? { role: "group", name: "", children, depth }
        : null;
    }
    if (interactiveOnly && element !== state.scopeElement && !interactive && !isEditableElement(element) && !isFrame) {
      return children.length
        ? { role: "group", name: "", children, depth }
        : null;
    }

    this.ensureRefState(state.leaseEpoch);
    let elementIndex = this._elementIds.get(element);
    if (elementIndex === undefined) {
      while (this._usedElementIndices.has(state.nextElementIndex)) {
        state.nextElementIndex++;
      }
      elementIndex = state.nextElementIndex++;
      if (state.refs) {
        this._elementIds.set(element, elementIndex);
        this._usedElementIndices.add(elementIndex);
        this._nextLocalElementIndex = Math.max(this._nextLocalElementIndex, elementIndex + 1);
      }
    } else if (state.refs) {
      this._usedElementIndices.add(elementIndex);
    }
    const ref = this._refFor(element, frameIndex, elementIndex, snapshotGen, state.refs, state.leaseEpoch);
    const type = tag == "input" ? (element.getAttribute("type") ?? "text").toLowerCase() : "";
    const node = {
      ref,
      frame_index: frameIndex,
      element_index: elementIndex,
      tag,
      role,
      name: accessibleName(element),
      labels: labelsFor(element).map(label => compactText(label)),
      text,
      depth,
      interactive,
      editable: isEditableElement(element),
      disabled: !!element.disabled || element.getAttribute("aria-disabled") == "true",
      hidden: false,
      box,
      children,
    };
    if (element.id) {
      node.id = String(element.id);
    }
    if (element.getAttribute("data-testid")) {
      node.test_id = element.getAttribute("data-testid");
    }
    if (tag == "a" && element.getAttribute("href")) {
      node.href = element.href;
    }
    if (tag == "input" || tag == "textarea" || tag == "select") {
      node.input_type = type;
      if (sensitiveKind) {
        node.value_redacted = true;
        node.value = "";
        node.redacted_marker = formatRedactedMarker(sensitiveKind, inputValue(element));
      } else if (tag === "input" && type === "file") {
        node.value = "";
        node.files = Array.from(element.files ?? [], f => f.name).filter(Boolean);
      } else {
        node.value = tag == "select"
          ? Array.from(element.selectedOptions ?? [], option => option.value)
          : inputValue(element);
      }
      node.checked = !!element.checked;
      node.placeholder = element.getAttribute("placeholder") ?? "";
      node.required = !!element.required;
      node.readonly = !!element.readOnly;
      node.multiple = !!element.multiple;
    }
    if (element.isContentEditable) {
      if (sensitiveKind) {
        node.value_redacted = true;
        node.value = "";
        node.redacted_marker = formatRedactedMarker(sensitiveKind, inputValue(element));
      } else {
        node.value = outboundValue(element);
      }
    }
    if (element.getAttribute("aria-expanded") != null) {
      node.expanded = element.getAttribute("aria-expanded") == "true";
    } else if (tag == "details") {
      node.expanded = !!element.open;
    }
    if (element.getAttribute("aria-selected") != null) {
      node.selected = element.getAttribute("aria-selected") == "true";
    } else if (tag == "option") {
      node.selected = !!element.selected;
    }
    if (isFrame) {
      const ordinal = state.frameOrdinal++;
      let browsingContextId = 0;
      try {
        browsingContextId = numberOrZero(
          element.frameLoader?.browsingContext?.id ?? element.browsingContext?.id,
        );
      } catch (ex) {}
      node.frame_ordinal = ordinal;
      node.browsing_context_id = browsingContextId;
      state.frames.push({
        ordinal,
        ref,
        box,
        browsingContextId,
        browsing_context_id: browsingContextId,
      });
    }
    return node;
  }

  inspectRef({ ref, scrollIntoView = false, expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    const resolved = this.lookupRef(ref, { expectedSnapshotGen, leaseEpoch });
    const element = resolved.element;
    if (!element) {
      return { outcome: "stale_ref" };
    }
    if (scrollIntoView) {
      this.actor.scrollElementIntoView(element);
    }
    const sensitiveKind = sensitiveKindFor(element);
    return {
      outcome: "ready",
      tag: element.localName?.toLowerCase() ?? "",
      role: inferredRole(element),
      name: accessibleName(element),
      text: sensitiveKind ? "" : compactText(safeVisibleText(element, 8192)),
      value: outboundValue(element, Boolean(sensitiveKind)),
      ...(sensitiveKind ? { value_redacted: true, redacted_marker: formatRedactedMarker(sensitiveKind, inputValue(element)) } : {}),
      checked: !!element.checked,
      disabled: !!element.disabled,
      visible: isElementVisible(element),
      interactive: isInteractiveElement(element),
      editable: isEditableElement(element),
      is_file_input: fileInput(element),
      multiple: !!element?.multiple,
      box: elementBox(element),
      browsing_context_id: this.browsingContext.id,
      inner_window_id: this.innerWindowId,
      principal_origin: this.principalOrigin,
    };
  }

  pageState({ ref = null, expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    const document = this.win?.document;
    const state = {
      outcome: "ready",
      url: document?.location?.href ?? "",
      title: document?.title ?? "",
      ready_state: document?.readyState ?? "uninitialized",
      text: compactText(safeVisibleText(document?.body, 20000), 20000),
      browsing_context_id: this.browsingContext.id,
      inner_window_id: this.innerWindowId,
    };
    if (ref) {
      state.element = this.inspectRef({ ref, expectedSnapshotGen, leaseEpoch });
    }
    return state;
  }

  _walkElements(root, visit) {
    if (!root) {
      return false;
    }
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      if (!node) {
        continue;
      }
      if (node.nodeType === 1 && visit(node) === true) {
        return true;
      }
      const children = node.children ? Array.from(node.children) : [];
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push(children[i]);
      }
      if (node.shadowRoot?.mode === "open") {
        const shadowChildren = Array.from(node.shadowRoot.children ?? []);
        for (let i = shadowChildren.length - 1; i >= 0; i--) {
          stack.push(shadowChildren[i]);
        }
      }
    }
    return false;
  }

  scrollDimensions() {
    const win = this.win;
    const doc = win?.document;
    const se = doc?.scrollingElement ?? doc?.documentElement;
    const body = doc?.body;
    const width = Math.max(
      numberOrZero(win?.innerWidth),
      numberOrZero(se?.scrollWidth),
      numberOrZero(body?.scrollWidth),
    );
    const height = Math.max(
      numberOrZero(win?.innerHeight),
      numberOrZero(se?.scrollHeight),
      numberOrZero(body?.scrollHeight),
    );
    return {
      outcome: "ready",
      width,
      height,
      viewport_width: numberOrZero(win?.innerWidth),
      viewport_height: numberOrZero(win?.innerHeight),
      scroll_x: numberOrZero(win?.scrollX),
      scroll_y: numberOrZero(win?.scrollY),
    };
  }

  findElements({
    text = null,
    role = null,
    name = null,
    selector = null,
    limit = 10,
    frameIndex = 0,
    expectedSnapshotGen = 0,
    leaseEpoch = 0,
  } = {}) {
    this.ensureRefState(leaseEpoch);
    const doc = this.win?.document;
    if (!doc) {
      return { outcome: "navigated", matches: [] };
    }
    const maxMatches = clamp(Math.floor(Number(limit) || 10), 1, 100);
    const wantedRole = role != null && String(role).trim() ? String(role).trim().toLowerCase() : null;
    const wantedName = name != null && String(name).trim() ? String(name).trim().toLowerCase() : null;
    const wantedText = text != null && String(text).trim() ? String(text).trim().toLowerCase() : null;
    const wantedSelector = selector != null && String(selector).trim() ? String(selector).trim() : null;
    if (!wantedRole && !wantedName && !wantedText && !wantedSelector) {
      return { outcome: "ready", matches: [] };
    }
    const textOnly = Boolean(wantedText && !wantedRole && !wantedName && !wantedSelector);

    const matches = [];
    this._walkElements(doc.documentElement ?? doc.body, el => {
      if (matches.length >= maxMatches) {
        return true;
      }
      const tag = el.localName?.toLowerCase() ?? "";
      if (["script", "style", "noscript", "template", "meta", "link", "base", "html", "head"].includes(tag)) {
        return false;
      }
      if (!isElementVisible(el)) {
        return false;
      }
      if (wantedSelector) {
        try {
          if (typeof el.matches !== "function" || !el.matches(wantedSelector)) {
            return false;
          }
        } catch {
          return false;
        }
      }
      const elRole = inferredRole(el);
      if (wantedRole && elRole !== wantedRole) {
        return false;
      }
      const sensitiveKind = sensitiveKindFor(el);
      const accName = accessibleName(el);
      if (wantedName) {
        const hay = `${accName} ${el.getAttribute?.("placeholder") ?? ""} ${el.getAttribute?.("title") ?? ""}`.toLowerCase();
        if (!hay.includes(wantedName)) {
          return false;
        }
      }
      if (wantedText) {
        const ownText = sensitiveKind ? "" : safeVisibleText(el, 8192).toLowerCase();
        if (!ownText.includes(wantedText) && !accName.toLowerCase().includes(wantedText)) {
          return false;
        }
        if (textOnly && !sensitiveKind) {
          const subChildren = [
            ...Array.from(el.children ?? []),
            ...(el.shadowRoot?.mode === "open" ? Array.from(el.shadowRoot.children ?? []) : []),
          ];
          for (const child of subChildren) {
            if (sensitiveKindFor(child)) {
              continue;
            }
            const childText = safeVisibleText(child, 8192).toLowerCase();
            if (childText.includes(wantedText) && isElementVisible(child)) {
              return false;
            }
          }
        }
      }
      const ref = this._mintOnDemandRef(el, frameIndex, expectedSnapshotGen, 1, leaseEpoch);
      const item = {
        ref,
        role: elRole,
        name: sensitiveKind ? accName : (accName || compactText(safeVisibleText(el, 256), 80)),
        tag,
        interactive: isInteractiveElement(el),
      };
      if (sensitiveKind) {
        item.redacted_marker = formatRedactedMarker(sensitiveKind, inputValue(el));
      } else if (tag === "input" && (el.getAttribute("type") ?? "").toLowerCase() === "file") {
        const fileNames = Array.from(el.files ?? [], f => f.name).filter(Boolean);
        if (fileNames.length) {
          item.files = fileNames;
        }
      }
      matches.push(item);
      return false;
    });

    return { outcome: "ready", matches };
  }

  bindFrameElement({ browsingContextId = 0, frameIndex = 0, expectedSnapshotGen = 0, firstElementIndex = 0, leaseEpoch = 0 } = {}) {
    const doc = this.win?.document;
    const targetId = numberOrZero(browsingContextId);
    if (!doc || !targetId) {
      return { outcome: "not_found" };
    }
    let found = null;
    this._walkElements(doc.documentElement ?? doc.body, el => {
      const tag = el.localName?.toLowerCase();
      if (tag !== "iframe" && tag !== "frame") {
        return false;
      }
      let bcId = 0;
      try {
        bcId = numberOrZero(el.frameLoader?.browsingContext?.id ?? el.browsingContext?.id);
      } catch {}
      if (bcId === targetId) {
        found = el;
        return true;
      }
      return false;
    });
    if (!found) {
      return { outcome: "not_found" };
    }
    const hostRef = this._mintOnDemandRef(found, frameIndex, expectedSnapshotGen, firstElementIndex, leaseEpoch);
    return {
      outcome: "ready",
      hostRef,
      box: elementBox(found),
      inner_window_id: this.innerWindowId,
      principal_origin: this.principalOrigin,
    };
  }

  matchSelector({
    selector = null,
    text = null,
    in_ref = null,
    state = null,
    value = null,
    frameIndex = 0,
    expectedSnapshotGen = 0,
    firstElementIndex = 0,
    leaseEpoch = 0,
  } = {}) {
    const doc = this.win?.document;
    if (!doc) {
      return { outcome: "navigated", matched: false };
    }
    let scopeRoot = doc.documentElement ?? doc.body;
    if (in_ref && in_ref !== "body") {
      const resolved = this.lookupRef(in_ref, { expectedSnapshotGen, leaseEpoch });
      if (!resolved.element) {
        return { outcome: "stale_ref", matched: false };
      }
      scopeRoot = resolved.element;
    } else if (in_ref === "body" && doc.body) {
      scopeRoot = doc.body;
    }

    const baseResult = {
      outcome: "ready",
      url: doc.location?.href ?? "",
      title: doc.title ?? "",
      ready_state: doc.readyState ?? "uninitialized",
    };
    const desiredState = state || "visible";

    const stateMatches = el => {
      if (!el) {
        return false;
      }
      const connected = el.isConnected !== false;
      switch (desiredState) {
        case "attached":
          return connected;
        case "detached":
          return !connected;
        case "visible":
          return connected && isElementVisible(el);
        case "hidden":
          // Absence is detached, never hidden (#15). Hidden requires an
          // existing connected element whose layout box/style is invisible.
          return connected && !isElementVisible(el);
        case "enabled":
          return connected && !(el.disabled || el.getAttribute?.("aria-disabled") === "true");
        case "disabled":
          return connected && !!(el.disabled || el.getAttribute?.("aria-disabled") === "true");
        case "checked":
          return connected && !!el.checked;
        case "editable":
          return connected && isEditableElement(el);
        default:
          return connected;
      }
    };

    const finishElement = el => {
      // Never compare sensitive values: even a negative/positive answer would
      // create a value oracle (#24, #30). Non-sensitive controls compare exactly.
      if (value != null && (isSensitiveField(el) || inputValue(el) !== String(value))) {
        return null;
      }
      return this._mintOnDemandRef(el, frameIndex, expectedSnapshotGen, firstElementIndex, leaseEpoch);
    };

    const includeHiddenForQuery = desiredState === "hidden" || desiredState === "detached";

    if (!selector && text != null) {
      const matches = findDeepestTextMatches(scopeRoot, String(text), { visibleOnly: !includeHiddenForQuery });
      if (desiredState === "detached") {
        return { ...baseResult, matched: matches.length === 0 };
      }
      for (const el of matches) {
        if (!stateMatches(el)) {
          continue;
        }
        const ref = finishElement(el);
        if (ref) {
          return { ...baseResult, matched: true, ref };
        }
      }
      return { ...baseResult, matched: false };
    }

    const raw = String(selector ?? "").trim();
    if (!raw) {
      return desiredState === "detached" ? { ...baseResult, matched: true } : { ...baseResult, matched: false };
    }

    let matches = [];
    if (/^text=/iu.test(raw)) {
      const needle = raw.slice(5).trim().replace(/^["']|["']$/gu, "");
      matches = findDeepestTextMatches(scopeRoot, needle, { visibleOnly: false });
    } else {
      let matcher;
      if (/^role=/iu.test(raw)) {
        const roleSpec = raw.slice(5).trim();
        const roleMatch = /^([a-z0-9_-]+)(?:\[\s*name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*))\s*\])?$/iu.exec(roleSpec);
        if (!roleMatch) {
          return { ...baseResult, matched: false, detail: "invalid role selector" };
        }
        const wantedRole = roleMatch[1].toLowerCase();
        const wantedName = (roleMatch[2] ?? roleMatch[3] ?? roleMatch[4] ?? "").trim().toLowerCase();
        matcher = el => {
          if (inferredRole(el) !== wantedRole) {
            return false;
          }
          if (!wantedName) {
            return true;
          }
          const acc = String(accessibleName(el) ?? "").toLowerCase();
          const txt = safeVisibleText(el, 8192, { includeHidden: includeHiddenForQuery }).toLowerCase();
          return acc.includes(wantedName) || txt.includes(wantedName);
        };
      } else {
        matcher = el => {
          try {
            return typeof el.matches === "function" && el.matches(raw);
          } catch {
            return false;
          }
        };
      }
      this._walkElements(scopeRoot, el => {
        if (matcher(el)) {
          matches.push(el);
        }
        return false;
      });
    }

    if (desiredState === "detached") {
      return { ...baseResult, matched: matches.length === 0 };
    }
    for (const el of matches) {
      if (!stateMatches(el)) {
        continue;
      }
      const ref = finishElement(el);
      if (ref) {
        return { ...baseResult, matched: true, ref };
      }
    }
    return { ...baseResult, matched: false };
  }

  cancelFetch({ request_id = null, requestId = request_id } = {}) {
    if (requestId != null) {
      const controller = this.activeFetches.get(String(requestId)) ?? this.activeFetches.get(requestId);
      controller?.abort();
      return { outcome: "done" };
    }
    this.abortAllFetches();
    return { outcome: "done" };
  }

  abortAllFetches() {
    for (const controller of this.activeFetches.values()) {
      try {
        controller.abort();
      } catch {}
    }
    this.activeFetches.clear();
  }

  dispose() {
    this.abortAllFetches();
  }
}
