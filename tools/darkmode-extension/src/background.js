(function (globalScope) {
  "use strict";

  const ICON_ACTIVE = "icons/toolbar-moon.svg";
  const ICON_INACTIVE = "icons/toolbar-sun.svg";
  const TOGGLE_COMMAND = "toggle-site-dark-mode";
  const FETCH_TIMEOUT_MS = 5000;
  const FETCH_MAX_BYTES = 2 * 1024 * 1024;
  const FETCH_CACHE_MAX = 128;
  const MAX_SITE_RULES = 2000;
  const VALID_LAYERS = new Set(["curtain", "base", "rules", "inline"]);
  const VALID_ORIGINS = new Set(["user", "author"]);
  const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const HTML_CONTENT_TYPE = /^\s*(?:text\/html|application\/xhtml\+xml)\b/i;
  const HTML_BODY_START = /^\uFEFF?\s*(?:<!doctype\s+html\b|<html\b)/i;

  function cloneValue(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function isUnsafeKey(key) {
    return typeof key !== "string" || UNSAFE_KEYS.has(key);
  }

  function isPlainObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  }

  function createBackgroundController({ browserApi, core, fetchFn } = {}) {
    if (!core) {
      throw new Error("StratacatDarkCore is required to initialize background controller.");
    }

    const {
      STORAGE_KEY,
      DARK_SURFACE_PRESETS,
      EXT_DEFAULT_DARK_CONFIG,
      canonicalizeSiteKey,
      isDarkModeActive,
      isEligibleUrl,
      normalizeExtensionConfig,
      normalizeStorageState,
      resolveSiteState,
      computeToggleConfig,
      sanitizeImportPayload,
      normalizeCssFetchUrl,
    } = core;

    const fetcher = typeof fetchFn === "function"
      ? fetchFn
      : (typeof globalScope.fetch === "function" ? globalScope.fetch.bind(globalScope) : null);

    let state = normalizeStorageState({ version: 1, globalDefault: EXT_DEFAULT_DARK_CONFIG, siteRules: {} });
    let loadPromise = null;
    let writeChain = Promise.resolve();
    let revision = Date.now();

    const lastActiveModes = new Map();
    const tabStatus = new Map();
    const injectedLayers = new Map();
    const layerChains = new Map();
    const fetchCache = new Map();

    let started = false;

    function nextRevision() {
      revision = Math.max(revision + 1, Date.now());
      return revision;
    }

    function ensureLoaded() {
      if (loadPromise) {
        return loadPromise.then(() => state);
      }
      loadPromise = (async () => {
        try {
          if (browserApi?.storage?.local?.get) {
            const stored = await browserApi.storage.local.get(STORAGE_KEY);
            const raw = stored && typeof stored === "object" ? stored[STORAGE_KEY] : undefined;
            state = normalizeStorageState(raw);
          } else {
            state = normalizeStorageState(undefined);
          }
        } catch {
          loadPromise = null;
          state = normalizeStorageState(undefined);
        }
        return state;
      })();
      return loadPromise;
    }

    function updateState(mutator) {
      const task = writeChain.then(async () => {
        await ensureLoaded();
        const current = state;
        const draft = cloneValue(current);
        const result = mutator(draft);
        if (result && result.__abort) {
          return { aborted: true, error: result.error, state: cloneValue(current) };
        }
        const normalized = normalizeStorageState(result);
        if (browserApi?.storage?.local?.set) {
          await browserApi.storage.local.set({ [STORAGE_KEY]: cloneValue(normalized) });
        }
        state = normalized;
        return { aborted: false, state: cloneValue(normalized) };
      });
      writeChain = task.catch(() => {});
      return task;
    }

    function getTabStatus(tabId) {
      const entry = typeof tabId === "number" ? tabStatus.get(tabId) : null;
      return {
        autoSkipped: Boolean(entry?.autoSkipped),
        overflowFallback: Boolean(entry?.overflowFallback),
      };
    }

    function clearTabData(tabId) {
      if (typeof tabId !== "number") {
        return;
      }
      tabStatus.delete(tabId);
      injectedLayers.delete(tabId);
      const prefix = tabId + ":";
      for (const key of Array.from(layerChains.keys())) {
        if (key.startsWith(prefix)) {
          layerChains.delete(key);
        }
      }
    }

    function clearFrameLayers(tabId, frameId) {
      if (typeof tabId !== "number") {
        return;
      }
      const frames = injectedLayers.get(tabId);
      if (frames) {
        frames.delete(frameId);
        if (frames.size === 0) {
          injectedLayers.delete(tabId);
        }
      }
      const prefix = tabId + ":" + frameId + ":";
      for (const key of Array.from(layerChains.keys())) {
        if (key.startsWith(prefix)) {
          layerChains.delete(key);
        }
      }
    }

    function getLayerMap(tabId, frameId, create) {
      let frames = injectedLayers.get(tabId);
      if (!frames) {
        if (!create) {
          return null;
        }
        frames = new Map();
        injectedLayers.set(tabId, frames);
      }
      let layers = frames.get(frameId);
      if (!layers) {
        if (!create) {
          return null;
        }
        layers = new Map();
        frames.set(frameId, layers);
      }
      return layers;
    }

    function deleteLayerEntry(tabId, frameId, layer) {
      const frames = injectedLayers.get(tabId);
      if (!frames) {
        return;
      }
      const layers = frames.get(frameId);
      if (!layers) {
        return;
      }
      layers.delete(layer);
      if (layers.size === 0) {
        frames.delete(frameId);
      }
      if (frames.size === 0) {
        injectedLayers.delete(tabId);
      }
    }

    async function applyCssLayer(tabId, frameId, message) {
      const layer = message?.layer;
      const css = message?.css;
      const origin = message?.origin;
      const layerRev = message?.revision;
      if (
        typeof tabId !== "number" ||
        !VALID_LAYERS.has(layer) ||
        !VALID_ORIGINS.has(origin) ||
        typeof css !== "string" ||
        typeof layerRev !== "number" ||
        !Number.isFinite(layerRev)
      ) {
        return { ok: true, applied: false };
      }
      const fId = typeof frameId === "number" ? frameId : 0;
      if (!browserApi?.tabs?.insertCSS) {
        return { ok: true, applied: false };
      }

      const lockKey = tabId + ":" + fId + ":" + layer;
      const prevTask = layerChains.get(lockKey) ?? Promise.resolve();
      const task = prevTask.then(async () => {
        const layers = getLayerMap(tabId, fId, false);
        const prev = layers?.get(layer) ?? null;
        if (prev && layerRev < prev.revision) {
          return { ok: true, applied: false };
        }
        const fallbackPrev = (
          !prev &&
          typeof message.prevCss === "string" &&
          message.prevCss &&
          VALID_ORIGINS.has(message.prevOrigin)
        )
          ? { css: message.prevCss, origin: message.prevOrigin }
          : null;
        const removeTarget = prev ?? fallbackPrev;
        if (css === "") {
          if (removeTarget && browserApi.tabs.removeCSS) {
            try {
              await browserApi.tabs.removeCSS(tabId, {
                code: removeTarget.css,
                frameId: fId,
                cssOrigin: removeTarget.origin,
              });
            } catch {
              // Tab or document may have navigated or closed.
            }
          }
          deleteLayerEntry(tabId, fId, layer);
          return { ok: true, applied: true };
        }
        if (prev && prev.css === css && prev.origin === origin) {
          prev.revision = Math.max(prev.revision, layerRev);
          return { ok: true, applied: true };
        }
        try {
          await browserApi.tabs.insertCSS(tabId, {
            code: css,
            frameId: fId,
            cssOrigin: origin,
            runAt: "document_start",
          });
        } catch {
          return { ok: true, applied: false };
        }
        if (
          removeTarget &&
          browserApi.tabs.removeCSS &&
          (prev || removeTarget.css !== css || removeTarget.origin !== origin)
        ) {
          try {
            await browserApi.tabs.removeCSS(tabId, {
              code: removeTarget.css,
              frameId: fId,
              cssOrigin: removeTarget.origin,
            });
          } catch {
            // Prior sheet may already have been discarded on navigation.
          }
        }
        getLayerMap(tabId, fId, true).set(layer, { css, origin, revision: layerRev });
        return { ok: true, applied: true };
      });
      const chained = task.catch(() => {});
      layerChains.set(lockKey, chained);
      try {
        return await task;
      } finally {
        if (layerChains.get(lockKey) === chained) {
          layerChains.delete(lockKey);
        }
      }
    }

    function lruGet(key) {
      if (!fetchCache.has(key)) {
        return undefined;
      }
      const value = fetchCache.get(key);
      fetchCache.delete(key);
      fetchCache.set(key, value);
      return value;
    }

    function lruSet(key, value) {
      if (fetchCache.has(key)) {
        fetchCache.delete(key);
      }
      fetchCache.set(key, value);
      while (fetchCache.size > FETCH_CACHE_MAX) {
        const oldestKey = fetchCache.keys().next().value;
        fetchCache.delete(oldestKey);
      }
    }

    async function readResponseWithLimit(response, controller) {
      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          const chunk = ArrayBuffer.isView(value)
            ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
            : new Uint8Array(value);
          total += chunk.byteLength;
          if (total > FETCH_MAX_BYTES) {
            try {
              await reader.cancel();
            } catch {
              // Ignore cancellation failure.
            }
            controller?.abort?.();
            return { tooLarge: true, css: "" };
          }
          chunks.push(chunk);
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return { tooLarge: false, css: new TextDecoder("utf-8").decode(merged) };
      }
      const css = await response.text();
      const byteLength = new TextEncoder().encode(css).byteLength;
      if (byteLength > FETCH_MAX_BYTES) {
        return { tooLarge: true, css: "" };
      }
      return { tooLarge: false, css };
    }

    async function fetchStylesheet(rawUrl) {
      const url = normalizeCssFetchUrl(rawUrl);
      if (!url) {
        return { ok: false, error: "Invalid stylesheet URL." };
      }
      const cached = lruGet(url);
      if (cached !== undefined) {
        return { ok: true, css: cached };
      }
      if (!fetcher) {
        return { ok: false, error: "Fetch unavailable." };
      }
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timer = setTimeout(() => {
        controller?.abort?.();
      }, FETCH_TIMEOUT_MS);
      try {
        const options = {
          credentials: "omit",
          redirect: "follow",
        };
        if (controller) {
          options.signal = controller.signal;
        }
        const response = await fetcher(url, options);
        if (response?.url && !normalizeCssFetchUrl(response.url)) {
          return { ok: false, error: "Disallowed redirect URL." };
        }
        if (!response || !response.ok) {
          return { ok: false, error: "HTTP " + (response?.status ?? "error") };
        }
        const contentType = response.headers?.get?.("content-type") ?? "";
        if (HTML_CONTENT_TYPE.test(contentType)) {
          return { ok: false, error: "Unexpected HTML response." };
        }
        const contentLengthHeader = response.headers?.get?.("content-length");
        if (contentLengthHeader != null && String(contentLengthHeader).trim() !== "") {
          const parsedLength = Number(contentLengthHeader);
          if (Number.isFinite(parsedLength) && parsedLength > FETCH_MAX_BYTES) {
            try {
              await response.body?.cancel?.();
            } catch {
              // Ignore cancellation failure.
            }
            controller?.abort?.();
            return { ok: false, error: "Stylesheet exceeds 2 MiB limit." };
          }
        }
        const { tooLarge, css } = await readResponseWithLimit(response, controller);
        if (tooLarge) {
          return { ok: false, error: "Stylesheet exceeds 2 MiB limit." };
        }
        if (HTML_BODY_START.test(css)) {
          return { ok: false, error: "Unexpected HTML response." };
        }
        lruSet(url, css);
        return { ok: true, css };
      } catch (err) {
        const message = err?.name === "AbortError"
          ? "Stylesheet fetch timed out."
          : String(err?.message || "Fetch failed.");
        return { ok: false, error: message };
      } finally {
        clearTimeout(timer);
      }
    }

    async function updateToolbarIcon(tabId, url) {
      if (typeof tabId !== "number" || !browserApi?.browserAction?.setIcon) {
        return;
      }
      const resolved = resolveSiteState(state, url || "");
      const active = Boolean(resolved.eligible && isDarkModeActive(resolved.config));
      try {
        await browserApi.browserAction.setIcon({
          tabId,
          path: active ? ICON_ACTIVE : ICON_INACTIVE,
        });
      } catch {
        // Tab may have closed before the icon update completed.
      }
    }

    async function resolveTab(requestedTabId, sender) {
      if (typeof requestedTabId === "number") {
        if (browserApi?.tabs?.get) {
          try {
            return await browserApi.tabs.get(requestedTabId);
          } catch {
            return null;
          }
        }
        return { id: requestedTabId, url: sender?.tab?.url ?? "" };
      }
      if (sender?.tab && typeof sender.tab.id === "number") {
        return sender.tab;
      }
      if (browserApi?.tabs?.query) {
        try {
          const tabs = await browserApi.tabs.query({ active: true, currentWindow: true });
          return Array.isArray(tabs) && tabs.length > 0 ? tabs[0] : null;
        } catch {
          return null;
        }
      }
      return null;
    }

    function buildTabStateResponse(tab) {
      const tabId = typeof tab?.id === "number" ? tab.id : null;
      const url = typeof tab?.url === "string" ? tab.url : "";
      const resolved = resolveSiteState(state, url);
      const status = getTabStatus(tabId);
      return {
        ok: true,
        tabId,
        eligible: resolved.eligible,
        siteKey: resolved.siteKey,
        url,
        config: resolved.config,
        globalDefault: resolved.globalDefault,
        hasSiteRule: resolved.hasSiteRule,
        source: resolved.source,
        autoSkipped: status.autoSkipped,
        overflowFallback: status.overflowFallback,
        presets: DARK_SURFACE_PRESETS,
      };
    }

    async function sendApplyStateToTab(tabId, config, { rev, preview = false } = {}) {
      if (typeof tabId !== "number" || !browserApi?.tabs?.sendMessage) {
        return;
      }
      const normalized = normalizeExtensionConfig(config, state.globalDefault);
      const payload = {
        type: "APPLY_STATE",
        revision: rev,
        config: normalized,
        active: normalized.mode !== "off",
      };
      if (preview) {
        payload.preview = true;
      }
      try {
        await browserApi.tabs.sendMessage(tabId, payload);
      } catch {
        // Tab may not have an active content script (restricted page or closing).
      }
    }

    async function broadcastTabs(predicate, rev) {
      if (!browserApi?.tabs?.query) {
        return;
      }
      let tabs = [];
      try {
        const result = await browserApi.tabs.query({});
        if (Array.isArray(result)) {
          tabs = result;
        }
      } catch {
        return;
      }
      for (const tab of tabs) {
        if (typeof tab?.id !== "number") {
          continue;
        }
        const url = typeof tab.url === "string" ? tab.url : "";
        const resolved = resolveSiteState(state, url);
        if (!predicate || predicate(tab, resolved)) {
          if (resolved.eligible) {
            await sendApplyStateToTab(tab.id, resolved.config, { rev });
          }
          await updateToolbarIcon(tab.id, url);
        }
      }
    }

    function normalizeRequestedSiteKey(rawKey, fallbackUrl) {
      if (typeof rawKey === "string" && rawKey.trim()) {
        if (isUnsafeKey(rawKey.trim())) {
          return null;
        }
        const key = canonicalizeSiteKey(rawKey);
        return key && !isUnsafeKey(key) ? key : null;
      }
      if (typeof fallbackUrl === "string" && isEligibleUrl(fallbackUrl)) {
        const key = canonicalizeSiteKey(fallbackUrl);
        return key && !isUnsafeKey(key) ? key : null;
      }
      return null;
    }

    async function toggleTab(tab) {
      await ensureLoaded();
      if (!tab || typeof tab.id !== "number" || !isEligibleUrl(tab.url || "")) {
        return { ok: true, state: buildTabStateResponse(tab) };
      }
      const siteKey = canonicalizeSiteKey(tab.url);
      if (!siteKey || isUnsafeKey(siteKey)) {
        return { ok: true, state: buildTabStateResponse(tab) };
      }
      let toggledConfig = null;
      const outcome = await updateState(draft => {
        const resolved = resolveSiteState(draft, tab.url);
        if (resolved.config.mode !== "off") {
          lastActiveModes.set(siteKey, resolved.config.mode);
        }
        const fallbackMode = lastActiveModes.get(siteKey)
          || (draft.globalDefault.mode === "filter" ? "filter" : "dynamic");
        toggledConfig = computeToggleConfig(resolved, fallbackMode);
        draft.siteRules[siteKey] = toggledConfig;
        return draft;
      });
      if (outcome.aborted) {
        return { ok: false, error: outcome.error };
      }
      const rev = nextRevision();
      await broadcastTabs((_t, resolved) => resolved.siteKey === siteKey, rev);
      return { ok: true, state: buildTabStateResponse(tab) };
    }

    async function handleMessage(message, sender) {
      if (!isPlainObject(message) || typeof message.type !== "string") {
        return undefined;
      }
      try {
        switch (message.type) {
          case "GET_TAB_STATE": {
            await ensureLoaded();
            const tab = await resolveTab(message.tabId, sender);
            return buildTabStateResponse(tab);
          }
          case "PREVIEW_SITE": {
            await ensureLoaded();
            const tab = await resolveTab(message.tabId, sender);
            const siteKey = normalizeRequestedSiteKey(message.siteKey, tab?.url);
            const base = (siteKey && Object.hasOwn(state.siteRules, siteKey))
              ? state.siteRules[siteKey]
              : state.globalDefault;
            const config = normalizeExtensionConfig(message.config, base);
            const rev = nextRevision();
            if (tab && typeof tab.id === "number") {
              await sendApplyStateToTab(tab.id, config, { rev, preview: true });
            }
            return { ok: true, config };
          }
          case "SET_SITE_CONFIG": {
            await ensureLoaded();
            const tab = await resolveTab(message.tabId, sender);
            const siteKey = normalizeRequestedSiteKey(message.siteKey, tab?.url);
            if (!siteKey) {
              return { ok: false, error: "Invalid site key." };
            }
            const outcome = await updateState(draft => {
              const hasExisting = Object.hasOwn(draft.siteRules, siteKey);
              if (!hasExisting && Object.keys(draft.siteRules).length >= MAX_SITE_RULES) {
                return { __abort: true, error: "Maximum site rule limit reached." };
              }
              const base = hasExisting ? draft.siteRules[siteKey] : draft.globalDefault;
              const nextConfig = normalizeExtensionConfig(message.config, base);
              draft.siteRules[siteKey] = nextConfig;
              if (nextConfig.mode !== "off") {
                lastActiveModes.set(siteKey, nextConfig.mode);
              }
              return draft;
            });
            if (outcome.aborted) {
              return { ok: false, error: outcome.error };
            }
            const rev = nextRevision();
            await broadcastTabs((_t, resolved) => resolved.siteKey === siteKey, rev);
            return { ok: true, state: buildTabStateResponse(tab) };
          }
          case "RESET_SITE_CONFIG": {
            await ensureLoaded();
            const tab = await resolveTab(message.tabId, sender);
            const siteKey = normalizeRequestedSiteKey(message.siteKey, tab?.url);
            if (!siteKey) {
              return { ok: false, error: "Invalid site key." };
            }
            await updateState(draft => {
              delete draft.siteRules[siteKey];
              return draft;
            });
            lastActiveModes.delete(siteKey);
            const rev = nextRevision();
            await broadcastTabs((_t, resolved) => resolved.siteKey === siteKey, rev);
            return { ok: true, state: buildTabStateResponse(tab) };
          }
          case "TOGGLE_SITE": {
            await ensureLoaded();
            const tab = await resolveTab(message.tabId, sender);
            return toggleTab(tab);
          }
          case "SET_GLOBAL_DEFAULT": {
            const outcome = await updateState(draft => {
              draft.globalDefault = normalizeExtensionConfig(message.config, draft.globalDefault);
              return draft;
            });
            const rev = nextRevision();
            await broadcastTabs((_t, resolved) => !resolved.hasSiteRule, rev);
            return {
              ok: true,
              globalDefault: outcome.state.globalDefault,
              state: outcome.state,
            };
          }
          case "GET_ALL_STATE": {
            await ensureLoaded();
            return {
              ok: true,
              state: cloneValue(state),
              presets: DARK_SURFACE_PRESETS,
            };
          }
          case "SET_SITE_RULE": {
            const siteKey = normalizeRequestedSiteKey(message.siteKey, null);
            if (!siteKey) {
              return { ok: false, error: "Invalid site key." };
            }
            const outcome = await updateState(draft => {
              const hasExisting = Object.hasOwn(draft.siteRules, siteKey);
              if (!hasExisting && Object.keys(draft.siteRules).length >= MAX_SITE_RULES) {
                return { __abort: true, error: "Maximum site rule limit reached." };
              }
              const base = hasExisting ? draft.siteRules[siteKey] : draft.globalDefault;
              const nextConfig = normalizeExtensionConfig(message.config, base);
              draft.siteRules[siteKey] = nextConfig;
              if (nextConfig.mode !== "off") {
                lastActiveModes.set(siteKey, nextConfig.mode);
              }
              return draft;
            });
            if (outcome.aborted) {
              return { ok: false, error: outcome.error };
            }
            const rev = nextRevision();
            await broadcastTabs((_t, resolved) => resolved.siteKey === siteKey, rev);
            return { ok: true, siteRules: outcome.state.siteRules };
          }
          case "DELETE_SITE_RULE": {
            const siteKey = normalizeRequestedSiteKey(message.siteKey, null);
            if (!siteKey) {
              return { ok: false, error: "Invalid site key." };
            }
            const outcome = await updateState(draft => {
              delete draft.siteRules[siteKey];
              return draft;
            });
            lastActiveModes.delete(siteKey);
            const rev = nextRevision();
            await broadcastTabs((_t, resolved) => resolved.siteKey === siteKey, rev);
            return { ok: true, siteRules: outcome.state.siteRules };
          }
          case "IMPORT_STATE": {
            const sanitized = sanitizeImportPayload(message.payload);
            if (!sanitized.ok) {
              return { ok: false, error: sanitized.error };
            }
            const outcome = await updateState(() => sanitized.state);
            lastActiveModes.clear();
            const rev = nextRevision();
            await broadcastTabs(null, rev);
            return { ok: true, state: outcome.state };
          }
          case "CONTENT_READY": {
            await ensureLoaded();
            const tabId = sender?.tab?.id;
            const frameId = typeof sender?.frameId === "number" ? sender.frameId : 0;
            const isSubframe = Boolean(message.isSubframe || frameId > 0);
            if (typeof tabId === "number") {
              clearFrameLayers(tabId, frameId);
              if (frameId === 0) {
                tabStatus.delete(tabId);
              }
            }
            const frameUrl = typeof message.url === "string" && message.url
              ? message.url
              : (sender?.url || sender?.tab?.url || "");
            const ruleUrl = isSubframe && typeof sender?.tab?.url === "string" && sender.tab.url
              ? sender.tab.url
              : frameUrl;
            const frameEligible = isEligibleUrl(frameUrl);
            const resolved = resolveSiteState(state, ruleUrl);
            const active = Boolean(frameEligible && resolved.eligible && isDarkModeActive(resolved.config));
            if (frameId === 0 && typeof tabId === "number") {
              await updateToolbarIcon(tabId, ruleUrl);
            }
            return {
              ok: true,
              revision,
              siteKey: resolved.siteKey,
              config: resolved.config,
              active,
            };
          }
          case "CONTENT_STATUS": {
            const tabId = sender?.tab?.id;
            const frameId = typeof sender?.frameId === "number" ? sender.frameId : 0;
            if (typeof tabId === "number") {
              const prev = getTabStatus(tabId);
              if (frameId === 0) {
                tabStatus.set(tabId, {
                  autoSkipped: Boolean(message.autoSkipped),
                  overflowFallback: Boolean(message.overflowFallback),
                });
              } else {
                tabStatus.set(tabId, {
                  autoSkipped: prev.autoSkipped,
                  overflowFallback: Boolean(prev.overflowFallback || message.overflowFallback),
                });
              }
            }
            return { ok: true };
          }
          case "APPLY_CSS_LAYER": {
            const tabId = sender?.tab?.id;
            const frameId = typeof sender?.frameId === "number" ? sender.frameId : 0;
            return applyCssLayer(tabId, frameId, message);
          }
          case "FETCH_STYLESHEET": {
            return fetchStylesheet(message.url);
          }
          default:
            return { ok: false, error: "Unknown message type." };
        }
      } catch (err) {
        return { ok: false, error: String(err?.message || err) };
      }
    }

    async function handleCommand(command) {
      if (command !== TOGGLE_COMMAND) {
        return undefined;
      }
      await ensureLoaded();
      const tab = await resolveTab(undefined, undefined);
      if (!tab) {
        return undefined;
      }
      return toggleTab(tab);
    }

    async function handleTabActivated(activeInfo) {
      if (typeof activeInfo?.tabId !== "number") {
        return;
      }
      await ensureLoaded();
      const tab = await resolveTab(activeInfo.tabId, undefined);
      if (tab) {
        await updateToolbarIcon(tab.id, tab.url || "");
      }
    }

    async function handleTabUpdated(tabId, changeInfo, tab) {
      if (typeof tabId !== "number") {
        return;
      }
      if (changeInfo?.url && !isEligibleUrl(changeInfo.url)) {
        clearTabData(tabId);
      }
      if (changeInfo?.url || changeInfo?.status === "loading" || changeInfo?.status === "complete") {
        await ensureLoaded();
        const url = changeInfo?.url || tab?.url || "";
        await updateToolbarIcon(tabId, url);
      }
    }

    function handleTabRemoved(tabId) {
      clearTabData(tabId);
    }

    function onMessageListener(message, sender) {
      if (!isPlainObject(message) || typeof message.type !== "string") {
        return undefined;
      }
      return handleMessage(message, sender);
    }

    function start() {
      if (started) {
        return;
      }
      started = true;
      browserApi?.runtime?.onMessage?.addListener?.(onMessageListener);
      browserApi?.commands?.onCommand?.addListener?.(handleCommand);
      browserApi?.tabs?.onActivated?.addListener?.(handleTabActivated);
      browserApi?.tabs?.onUpdated?.addListener?.(handleTabUpdated);
      browserApi?.tabs?.onRemoved?.addListener?.(handleTabRemoved);
      ensureLoaded();
    }

    function dispose() {
      if (!started) {
        return;
      }
      started = false;
      browserApi?.runtime?.onMessage?.removeListener?.(onMessageListener);
      browserApi?.commands?.onCommand?.removeListener?.(handleCommand);
      browserApi?.tabs?.onActivated?.removeListener?.(handleTabActivated);
      browserApi?.tabs?.onUpdated?.removeListener?.(handleTabUpdated);
      browserApi?.tabs?.onRemoved?.removeListener?.(handleTabRemoved);
      tabStatus.clear();
      injectedLayers.clear();
      layerChains.clear();
      fetchCache.clear();
      lastActiveModes.clear();
    }

    function getDebugState() {
      let layerCount = 0;
      for (const frames of injectedLayers.values()) {
        for (const layers of frames.values()) {
          layerCount += layers.size;
        }
      }
      return {
        state: cloneValue(state),
        revision,
        tabStatusSize: tabStatus.size,
        injectedLayerCount: layerCount,
        fetchCacheSize: fetchCache.size,
      };
    }

    return {
      start,
      dispose,
      handleMessage,
      handleCommand,
      handleTabActivated,
      handleTabUpdated,
      handleTabRemoved,
      applyCssLayer,
      fetchStylesheet,
      getDebugState,
    };
  }

  const exportsObj = { createBackgroundController };
  globalScope.__StratacatDarkBackground = exportsObj;
  if (typeof module === "object" && module && module.exports) {
    module.exports = exportsObj;
  }
  if (
    globalScope.browser?.runtime?.onMessage &&
    globalScope.StratacatDarkCore &&
    !globalScope.__STRATACAT_DARKMODE_SKIP_AUTOSTART
  ) {
    const defaultController = createBackgroundController({
      browserApi: globalScope.browser,
      core: globalScope.StratacatDarkCore,
      fetchFn: typeof globalScope.fetch === "function" ? globalScope.fetch.bind(globalScope) : null,
    });
    defaultController.start();
    globalScope.__StratacatDarkBackgroundController = defaultController;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
