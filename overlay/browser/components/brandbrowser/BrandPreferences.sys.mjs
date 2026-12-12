/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this file,
 * You can obtain one at http://mozilla.org/MPL/2.0/. */

import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { BrandDarkModeService } from "resource:///modules/brandbrowser/BrandDarkModeService.sys.mjs";
import { DARK_MODES, DARK_SURFACE_PRESETS, STEALTH_UNDER_RFP_PREF } from "resource:///modules/brandbrowser/core/BrandDarkModeSchema.mjs";
import { BrandRouter } from "resource:///modules/brandbrowser/BrandRouter.sys.mjs";
import {
  REFERER_MODES,
  hasValidGeoSpoof,
  parseGeoCoordinates,
} from "resource:///modules/brandbrowser/core/BrandSchema.mjs";

import { ENDPOINT_KEYS, normalizeRefererOrigin } from "./core/BrandEndpointPolicy.mjs";
import { PRESET_IDS, PRIVACY_PRESETS } from "./core/BrandPrivacyPresets.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  BrandBrowserGlue: "resource:///modules/brandbrowser/BrandBrowserGlue.sys.mjs",
  BrandImageSearch: "resource:///modules/brandbrowser/BrandImageSearch.sys.mjs",
  validateCustomImageSearchService:
    "resource:///modules/brandbrowser/BrandImageSearch.sys.mjs",
});

// A parent on a row describes the dependency, independently of the saved value.
const PRIVACY_ROWS = [
  { key: "resistFingerprinting", label: "rfp", description: true },
  { key: "letterboxing", label: "letterboxing", description: true, parent: "resistFingerprinting" },
  { key: "spoofTimezoneUtc", label: "timezone", description: true, parent: "resistFingerprinting" },
  { key: "allowDynamicTheme", label: "theme", description: true, parent: "resistFingerprinting" },
  { key: "strictFirstPartyIsolation", label: "fpi", description: true, pref: "privacy.firstparty.isolate" },
  { key: "mockBeaconApi", label: "beacon", description: true },
  { key: "blockWebRtc", label: "vpn-webrtc", vpnLock: true },
  { key: "blockPrivateNetwork", label: "vpn-private-network", vpnLock: true },
  { key: "geoEnabled", vpnLock: true, label: "geo", description: true, pref: "geo.enabled" },
  { key: "geoUseNetwork", vpnLock: true, label: "geo-network", parent: "geoEnabled", pref: "geo.provider.use_geoclue" },
  { key: "geoSpoofEnabled", label: "geo-spoof", description: true },
  { key: "wakeLock", label: "wake", description: true },
  { key: "screenWakeLock", label: "wake-screen", parent: "wakeLock", pref: "dom.screenwakelock.enabled" },
  { key: "videoWakeLock", label: "wake-video", parent: "wakeLock", pref: "media.video-wakelock" },
];

function localize(node, id, args) {
  node.ownerDocument.l10n.setAttributes(node, "brand-settings-" + id, args);
}

function append(parent, tag, id) {
  const node = parent.ownerDocument.createElementNS("http://www.w3.org/1999/xhtml", tag);
  if (id) {
    localize(node, id);
  }
  parent.append(node);
  return node;
}

function activeBrand(win) {
  const embedder = win.browsingContext?.embedderElement;
  const id = embedder?.hasAttribute?.("usercontextid")
    ? Number(embedder.getAttribute("usercontextid"))
    : BrandRouter.activeWindowUserContextId(
        win.docShell?.chromeEventHandler?.ownerGlobal ??
        win.docShell?.chromeEventHandler?.ownerDocument?.defaultView,
      );
  if (!(id > 0)) {
    return null;
  }
  const brand = BrandCatalog.getCachedBrandByContextId(id);
  return brand && !brand.archived && !brand.deletionState ? brand : null;
}

function contextBar(win, doc) {
  const bar = append(doc.getElementById("search-container"), "div");
  bar.id = "brandbrowser-settings-brand-bar";
  const dot = append(bar, "span");
  dot.className = "brandbrowser-brand-dot";
  const label = append(bar, "label");
  append(label, "span", "brand");
  const select = append(label, "select");
  append(bar, "small", "scope");
  const status = append(bar, "span");
  status.setAttribute("role", "status");
  const header = bar.parentElement;
  const main = header.closest(".main-content");
  const observer = new win.ResizeObserver(() => {
    main.style.setProperty("--brand-settings-header-height", header.getBoundingClientRect().height + "px");
  });
  observer.observe(header);
  win.addEventListener("unload", () => observer.disconnect(), { once: true });

  select.addEventListener("change", async () => {
    const brand = BrandCatalog.getCachedBrand(select.value);
    select.value = activeBrand(win)?.uuid ?? "";
    if (!brand || brand.archived || brand.deletionState) {
      return;
    }
    try {
      const chrome = win.browsingContext.topChromeWindow;
      const controller = await lazy.BrandBrowserGlue.getWindowController(chrome);
      const browser = chrome.gBrowser;
      const existing = Array.from(browser.tabs).find(tab =>
        !tab.closing && Number(tab.getAttribute("usercontextid")) === brand.userContextId &&
        tab.linkedBrowser.currentURI?.specIgnoringRef === "about:preferences"
      );
      // A tab's container is immutable. Switch to the destination container
      // before navigating, leaving this document bound to its original Brand.
      if (!controller?.switchBrand(brand.uuid, { newTab: !existing })) {
        throw new Error("Could not select the destination Profile");
      }
      if (existing) {
        browser.selectedTab = existing;
      }
      if (Number(browser.selectedTab.getAttribute("usercontextid")) !== brand.userContextId) {
        throw new Error("Destination tab changed while switching Profiles");
      }
      chrome.openTrustedLinkIn("about:preferences" + win.location.hash, "current", {
        userContextId: brand.userContextId,
      });
    } catch (ex) {
      console.error(ex);
      localize(status, "switch-error");
    }
  });

  return brand => {
    select.replaceChildren();
    if (!brand) {
      append(select, "option", "no-brand").value = "";
    }
    for (const item of BrandCatalog.getCachedBrands()) {
      if (!item.archived && !item.deletionState) {
        const option = append(select, "option");
        option.value = item.uuid;
        option.textContent = item.name;
      }
    }
    select.value = brand?.uuid ?? "";
    select.disabled = select.options.length < 2;
    dot.style.backgroundColor = brand?.accent ?? "";
  };
}

function geoSpoofForm(fields, savePrivacy) {
  const panel = append(fields, "form");
  panel.className = "brandbrowser-geo-spoof-panel";
  panel.hidden = true;
  panel.style.setProperty("margin-block-end", "var(--space-small)");

  function addInput(parent, name, size) {
    const label = append(parent, "label");
    label.className = "brandbrowser-geo-spoof-field";
    append(label, "span", "geo-spoof-" + name);
    const input = append(label, "input");
    input.type = "text";
    input.size = size;
    input.value = "";
    input.setAttribute("data-geo-field", name);
    input.style.setProperty("max-inline-size", "100%");
    if (name !== "paste") {
      input.setAttribute("inputmode", "decimal");
    }
    return input;
  }

  const paste = addInput(panel, "paste", 48);
  localize(paste, "geo-spoof-paste-placeholder");
  const coordinates = append(panel, "div");
  coordinates.className = "brandbrowser-geo-spoof-grid";
  coordinates.style.setProperty("margin-block-start", "var(--space-small)");
  const latitude = addInput(coordinates, "latitude", 12);
  const longitude = addInput(coordinates, "longitude", 12);
  const accuracy = addInput(coordinates, "accuracy", 12);
  const actions = append(panel, "div");
  actions.className = "brandbrowser-geo-spoof-actions";
  const apply = append(actions, "button", "geo-spoof-apply");
  apply.type = "submit";
  apply.setAttribute("data-geo-action", "apply");
  const clear = append(actions, "button", "geo-spoof-clear");
  clear.type = "button";
  clear.setAttribute("data-geo-action", "clear");
  const status = append(actions, "small");
  status.className = "brandbrowser-geo-spoof-status";
  status.setAttribute("role", "status");
  let editing = false;

  function clearStatus() {
    status.removeAttribute("data-l10n-id");
    status.removeAttribute("data-l10n-args");
    status.textContent = "";
  }

  function fillCoordinates(raw) {
    const parsed = parseGeoCoordinates(raw);
    if (!parsed) {
      return false;
    }
    latitude.value = String(parsed.latitude);
    longitude.value = String(parsed.longitude);
    clearStatus();
    return true;
  }

  function refresh(privacy, reset) {
    panel.hidden = !privacy?.geoSpoofEnabled;
    if (reset || panel.hidden) {
      editing = false;
      paste.value = "";
      clearStatus();
    }
    if (editing) {
      return;
    }
    for (const [input, saved] of [
      [latitude, privacy?.geoSpoofLatitude ?? ""],
      [longitude, privacy?.geoSpoofLongitude ?? ""],
      [accuracy, privacy?.geoSpoofAccuracy ?? 100],
    ]) {
      if (input.value !== String(saved)) {
        input.value = String(saved);
        clearStatus();
      }
    }
    if (!panel.hidden && !hasValidGeoSpoof(privacy)) {
      localize(status, "geo-spoof-missing");
    }
  }

  panel.addEventListener("input", ({ target }) => {
    editing = true;
    if (target === paste) {
      fillCoordinates(target.value);
    }
  });
  for (const input of [paste, latitude]) {
    input.addEventListener("paste", event => {
      const raw = event.clipboardData?.getData("text/plain");
      if (raw && fillCoordinates(raw)) {
        event.preventDefault();
        editing = true;
        if (input === paste) {
          paste.value = raw;
        }
      }
    });
  }

  panel.addEventListener("submit", async event => {
    event.preventDefault();
    editing = true;
    if (!latitude.value.trim() && !longitude.value.trim() && paste.value.trim()) {
      fillCoordinates(paste.value);
    }
    const lat = latitude.value.trim() ? Number(latitude.value) : NaN;
    const lon = longitude.value.trim() ? Number(longitude.value) : NaN;
    const acc = accuracy.value.trim() ? Number(accuracy.value) : 100;
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 ||
        !Number.isFinite(lon) || lon < -180 || lon > 180 ||
        !Number.isFinite(acc) || acc < 1 || acc > 100000) {
      localize(status, "geo-spoof-invalid");
      return;
    }
    await savePrivacy({
      geoSpoofEnabled: true,
      geoSpoofLatitude: lat,
      geoSpoofLongitude: lon,
      geoSpoofAccuracy: acc,
    }, privacy => {
      refresh(privacy, true);
      localize(status, "geo-spoof-saved", {
        latitude: String(privacy?.geoSpoofLatitude ?? lat),
        longitude: String(privacy?.geoSpoofLongitude ?? lon),
      });
    });
  });
  clear.addEventListener("click", async () => {
    await savePrivacy({
      geoSpoofLatitude: null,
      geoSpoofLongitude: null,
      geoSpoofAccuracy: 100,
    }, privacy => refresh(privacy, true));
  });
  return {
    refresh,
    focusPasteIfMissing() {
      if (!panel.hidden && status.getAttribute("data-l10n-id") === "brand-settings-geo-spoof-missing") {
        paste.focus();
      }
    },
  };
}

function labelledControl(parent, tag, labelId) {
  const label = append(parent, "label");
  append(label, "span", labelId);
  return append(label, tag);
}

function refererEditor(parent, profile, save) {
  const form = append(parent, "form");
  form.className = "brandbrowser-referer-editor";
  const mode = labelledControl(form, "select", profile ? "profile-referer" : "brand-referer");
  mode.name = "refererMode";
  for (const id of profile ? REFERER_MODES.slice(1) : REFERER_MODES) {
    append(mode, "option", "referer-" + id).value = id;
  }
  const origin = labelledControl(form, "input", "referer-origin");
  origin.name = "refererCustomOrigin";
  const apply = append(form, "button", "save-origin");
  apply.type = "submit";
  const status = append(form, "small");
  status.setAttribute("role", "status");
  let previous;
  function showCustom() {
    apply.hidden = origin.parentElement.hidden = mode.value !== "custom-origin";
    status.hidden = true;
  }
  async function commit() {
    let value = "";
    if (mode.value === "custom-origin") {
      try {
        value = normalizeRefererOrigin(origin.value);
      } catch {
        localize(status, "invalid-origin");
        status.hidden = false;
        origin.focus();
        return;
      }
    }
    status.hidden = true;
    origin.value = value;
    await save({ refererMode: mode.value, refererCustomOrigin: value });
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    commit().catch(console.error);
  });
  mode.addEventListener("change", () => {
    showCustom();
    if (mode.value === "custom-origin") {
      origin.focus();
    } else {
      commit().catch(console.error);
    }
  });
  return (savedMode, savedOrigin, reset = false) => {
    if (reset || previous?.mode !== savedMode || previous?.origin !== savedOrigin) {
      previous = { mode: savedMode, origin: savedOrigin };
      mode.value = savedMode;
      origin.value = savedOrigin;
      showCustom();
    }
  };
}

function profileHardeningCard(host) {
  const glue = lazy.BrandBrowserGlue;
  const prefs = Services.prefs;
  const card = append(host, "section");
  card.id = "brandbrowser-profile-hardening";
  append(card, "h2", "profile-hardening");
  const grid = append(card, "div");
  grid.className = "brandbrowser-preset-grid";
  const presetStatus = append(card, "small", "preset-error");
  presetStatus.setAttribute("role", "status");
  presetStatus.hidden = true;
  const presets = PRESET_IDS.map(id => {
    const button = append(grid, "button");
    button.type = "button";
    button.dataset.preset = id;
    const name = append(button, "strong");
    const description = append(button, "span");
    const { nameId, descriptionId } = PRIVACY_PRESETS[id];
    host.ownerDocument.l10n.setAttributes(name, nameId);
    host.ownerDocument.l10n.setAttributes(description, descriptionId);
    const badge = append(button, "small", "active-preset");
    button.addEventListener("click", () => {
      try {
        glue.applyPrivacyPreset(id);
        presetStatus.hidden = true;
      } catch (error) {
        console.error(error);
        presetStatus.hidden = false;
      }
    });
    return { id, button, badge };
  });

  const modePref = "stratacat.referer.defaultMode";
  const originPref = "stratacat.referer.defaultCustomOrigin";
  const refreshReferer = refererEditor(card, true, patch => {
    const index = REFERER_MODES.indexOf(patch.refererMode);
    if (index < 1 || prefs.prefIsLocked(modePref) || prefs.prefIsLocked(originPref)) {
      return;
    }
    prefs.setStringPref(originPref, patch.refererCustomOrigin);
    prefs.setIntPref(modePref, index);
    Services.obs.notifyObservers(null, "stratacat-profile-hardening-changed");
  });
  const advanced = append(card, "details");
  append(advanced, "summary", "gecko-referer");
  const refControls = [];
  for (const [key, labels] of [
    ["XOriginPolicy", ["cross-any", "cross-domain", "cross-host"]],
    ["XOriginTrimmingPolicy", ["trim-full", "trim-path", "trim-origin"]],
    ["spoofSource", ["source-original", "source-target"]],
  ]) {
    const pref = "network.http.referer." + key;
    const select = labelledControl(advanced, "select", "gecko-" + key);
    select.name = pref;
    labels.forEach((label, i) => { append(select, "option", label).value = String(i); });
    select.addEventListener("change", () => {
      if (!prefs.prefIsLocked(pref)) {
        if (key === "spoofSource") {
          prefs.setBoolPref(pref, select.value === "1");
        } else {
          prefs.setIntPref(pref, Number(select.value));
        }
        Services.obs.notifyObservers(null, "stratacat-profile-hardening-changed");
      }
    });
    refControls.push(() => {
      select.value = String(key === "spoofSource"
        ? Number(prefs.getBoolPref(pref, false)) : prefs.getIntPref(pref, 0));
      select.disabled = prefs.prefIsLocked(pref);
    });
  }
  const details = append(card, "details");
  append(details, "summary", "endpoints");
  const muted = append(details, "p", "airgap-muted");
  const endpoints = ENDPOINT_KEYS.map(key => {
    const form = append(details, "form");
    const input = labelledControl(form, "input", "endpoint-" + key);
    input.name = key;
    input.spellcheck = false;
    const save = append(form, "button", "save-endpoint");
    save.type = "submit";
    const reset = append(form, "button", "reset-endpoint");
    reset.type = "button";
    const status = append(form, "small");
    status.setAttribute("role", "status");
    let previous;
    function store(value) {
      try {
        const state = glue.saveEndpointOverrides({ [key]: value });
        input.value = state.endpoints[key];
        localize(status, "endpoint-saved");
      } catch {
        localize(status, "invalid-endpoint");
        input.focus();
      }
    }
    form.addEventListener("submit", event => {
      event.preventDefault();
      store(input.value);
    });
    reset.addEventListener("click", () => store(""));
    return state => {
      const value = state.endpoints[key];
      if (value !== previous) {
        previous = input.value = value;
      }
      reset.disabled = save.disabled = input.disabled = prefs.prefIsLocked("stratacat.endpoints." + key);
    };
  });
  function refresh() {
    const state = glue.getProfileHardeningState();
    for (const { id, button, badge } of presets) {
      const active = id === state.presetId;
      button.setAttribute("aria-pressed", String(active));
      badge.hidden = !active;
      button.disabled = prefs.prefIsLocked("stratacat.privacy.preset") ||
        (prefs.prefIsLocked("stratacat.privacy.onboardingCompleted") && !state.onboardingCompleted);
    }
    const index = prefs.getIntPref(modePref, 1);
    refreshReferer(index >= 1 && index < REFERER_MODES.length ? REFERER_MODES[index] : "default",
      prefs.getStringPref(originPref, ""));
    for (const control of card.querySelector(".brandbrowser-referer-editor").elements) {
      control.disabled = prefs.prefIsLocked(modePref) || prefs.prefIsLocked(originPref);
    }
    for (const update of refControls) {
      update();
    }
    muted.hidden = state.presetId !== "airgap";
    for (const update of endpoints) {
      update(state);
    }
  }
  refresh();
  return refresh;
}

function privacyCard(host, win) {
  const card = append(host, "section");
  card.id = "brandbrowser-privacy-card";
  const header = append(card, "header");
  append(header, "h2", "selected-brand");
  const badge = append(header, "span");
  badge.className = "brandbrowser-brand-pill";
  const fields = append(card, "fieldset");
  fields.disabled = true;
  const controls = new Map();
  let safeguards, lockedNotice, geoSpoof;
  const status = append(card, "small");
  status.setAttribute("role", "status");
  let uuid, renderedUuid, revision = 0, saving = false;

  for (const { key, label, description, parent, pref, vpnLock } of PRIVACY_ROWS) {
    if (vpnLock && !safeguards) {
      safeguards = append(fields, "fieldset");
      append(safeguards, "legend", "vpn-safeguards");
      lockedNotice = append(safeguards, "small", "vpn-locked");
    }
    const row = append(vpnLock ? safeguards : fields, "label");
    row.className = "brandbrowser-pref-row";
    if (parent) {
      row.classList.add("brandbrowser-pref-sublist");
    }
    const input = append(row, "input");
    input.type = "checkbox";
    input.value = key;
    controls.set(key, input);
    const copy = append(row, "span");
    append(copy, "span", label);
    if (pref) {
      const code = append(copy, "code");
      code.className = "brandbrowser-pref-code";
      code.textContent = pref;
    }
    if (description) {
      append(copy, "small", label + "-description");
    }
    if (key === "geoSpoofEnabled") {
      geoSpoof = geoSpoofForm(fields, savePrivacy);
    }
  }

  const refreshReferer = refererEditor(fields, false, savePrivacy);

  async function refresh() {
    const generation = ++revision;
    const brand = activeBrand(win);
    uuid = brand?.uuid;
    localize(badge, brand ? "applies" : "no-brand", brand ? { brand: brand.name } : undefined);
    fields.disabled = true;
    try {
      const privacy = uuid ? await BrandCatalog.getBrandPrivacy(uuid) : null;
      if (generation !== revision || !card.isConnected) {
        return;
      }
      const routed = !!brand?.route?.type && brand.route.type !== "direct";
      lockedNotice.hidden = !routed;
      for (const { key, parent, vpnLock } of PRIVACY_ROWS) {
        const input = controls.get(key);
        if (routed && vpnLock) {
          input.checked = key === "blockWebRtc" || key === "blockPrivateNetwork";
          input.disabled = true;
          continue;
        }
        if (key === "wakeLock") {
          input.checked = !!(privacy?.screenWakeLock && privacy?.videoWakeLock);
          input.indeterminate = !!privacy?.screenWakeLock !== !!privacy?.videoWakeLock;
        } else {
          input.checked = !!privacy?.[key];
        }
        input.disabled = !!parent && parent !== "wakeLock" && !privacy?.[parent];
      }
      refreshReferer(privacy?.refererMode ?? "inherit", privacy?.refererCustomOrigin ?? "", uuid !== renderedUuid);
      geoSpoof.refresh(privacy, uuid !== renderedUuid);
      renderedUuid = uuid;
      fields.disabled = saving || !privacy;
    } catch (ex) {
      if (generation === revision) {
        console.error(ex);
        localize(status, "privacy-error");
      }
    }
  }

  async function savePrivacy(patch, onSaved) {
    if (saving || fields.disabled || !uuid || activeBrand(win)?.uuid !== uuid) {
      return false;
    }
    const savedUuid = uuid;
    saving = fields.disabled = true;
    status.removeAttribute("data-l10n-id");
    status.textContent = "";
    try {
      const privacy = await BrandCatalog.setBrandPrivacy(savedUuid, patch);
      if (activeBrand(win)?.uuid === savedUuid && card.isConnected) {
        onSaved?.(privacy);
        return true;
      }
    } catch (ex) {
      console.error(ex);
      localize(status, "privacy-error");
    } finally {
      saving = false;
      await refresh();
    }
    return false;
  }

  fields.addEventListener("change", async ({ target }) => {
    if (controls.get(target.value) !== target) {
      return;
    }
    if (target.disabled || activeBrand(win)?.uuid !== uuid) {
      await refresh();
      return;
    }
    const patch = target.value === "wakeLock"
      ? { screenWakeLock: target.checked, videoWakeLock: target.checked }
      : { [target.value]: target.checked };
    if (await savePrivacy(patch) && patch.geoSpoofEnabled === true) {
      geoSpoof.focusPasteIfMissing();
    }
  });
  refresh();
  return refresh;
}

function imageSearchCard(host) {
  const card = append(host, "section");
  card.id = "brandbrowser-image-search-card";
  append(card, "h2", "image-search");
  const list = append(card, "div");
  const form = append(card, "form");
  const name = append(form, "input", "service-name");
  const template = append(form, "input", "service-template");
  const add = append(form, "button", "service-add");
  add.type = "submit";
  const status = append(card, "small");
  status.setAttribute("role", "status");

  let renderSeq = 0;
  async function render() {
    const seq = ++renderSeq;
    const services = await lazy.BrandImageSearch.getServices();
    if (seq !== renderSeq || !card.isConnected) {
      return;
    }
    list.replaceChildren();
    for (const service of services) {
      const row = append(list, "div");
      row.className = "brandbrowser-service-row";
      const label = append(row, "label");
      const checkbox = append(label, "input");
      checkbox.type = "checkbox";
      checkbox.checked = service.enabled;
      append(label, "span").textContent = service.name;
      const code = append(row, "code");
      code.className = "brandbrowser-pref-code";
      code.textContent = service.urlTemplate;
      checkbox.addEventListener("change", async () => {
        checkbox.disabled = true;
        try {
          await lazy.BrandImageSearch.setServiceEnabled(service.id, checkbox.checked);
          clearStatus();
        } catch (ex) {
          checkbox.checked = !checkbox.checked;
          report(ex);
        } finally {
          checkbox.disabled = false;
        }
      });
      if (!service.builtin) {
        const remove = append(row, "button", "service-remove");
        remove.addEventListener("click", async () => {
          remove.disabled = true;
          try {
            await lazy.BrandImageSearch.removeCustomService(service.id);
            row.remove();
            clearStatus();
          } catch (ex) {
            remove.disabled = false;
            report(ex);
          }
        });
      }
    }
  }

  function clearStatus() {
    status.removeAttribute("data-l10n-id");
    status.textContent = "";
  }
  function report(ex) {
    console.error(ex);
    localize(status, "service-error");
  }

  form.addEventListener("submit", async event => {
    event.preventDefault();
    const urlTemplate = template.value.trim();
    const serviceName = name.value.trim();
    const service = { name: serviceName, urlTemplate };
    if (!lazy.validateCustomImageSearchService(service)) {
      localize(status, "service-invalid");
      (serviceName ? template : name).focus();
      return;
    }
    if (add.disabled) {
      return;
    }
    add.disabled = true;
    try {
      await lazy.BrandImageSearch.addCustomService(service);
      form.reset();
      clearStatus();
      await render();
      name.focus();
    } catch (ex) {
      report(ex);
    } finally {
      add.disabled = false;
    }
  });
  render().catch(report);
}

function darkModeCard(host, win, createFields) {
  const { ownerDocument: doc } = host;
  const service = BrandDarkModeService;
  const notice = append(host, "section");
  notice.id = "brandbrowser-darkmode-rfp-notice";
  notice.hidden = true;
  const explanation = append(notice, "p", "darkmode-rfp-notice");
  explanation.id = "brandbrowser-darkmode-rfp-explanation";
  const stealthLabel = append(notice, "label");
  const stealth = append(stealthLabel, "input");
  stealth.type = "checkbox";
  stealth.id = "brandbrowser-darkmode-stealth-under-rfp";
  append(stealthLabel, "span", "darkmode-stealth-under-rfp");
  stealth.addEventListener("change", () => {
    Services.prefs.setBoolPref(STEALTH_UNDER_RFP_PREF, stealth.checked);
  });
  const allow = append(notice, "button", "darkmode-allow-dynamic-theme");
  allow.id = "brandbrowser-darkmode-allow-dynamic-theme";
  allow.type = "button";
  allow.setAttribute("aria-describedby", explanation.id);

  append(host, "h2", "darkmode-heading");
  append(host, "p", "darkmode-description");
  const profile = append(host, "section");
  append(profile, "h3", "darkmode-profile-default");
  const profileFields = append(profile, "div");
  profileFields.id = "brandbrowser-darkmode-profile-fields";
  const renderProfile = createFields(profileFields, DARK_SURFACE_PRESETS, (patch, live) => {
    if (!live) {
      save(() => service.setProfileDefault({ ...service.getProfileDefault(), ...patch }));
    }
  });

  const brandSection = append(host, "section");
  brandSection.hidden = true;
  const brandTitle = append(brandSection, "h3");
  brandTitle.id = "brandbrowser-darkmode-brand-heading";
  const inheritLabel = append(brandSection, "label");
  const inherit = append(inheritLabel, "input");
  inherit.id = "brandbrowser-darkmode-use-profile-default";
  inherit.type = "checkbox";
  append(inheritLabel, "span", "darkmode-use-profile-default");
  const brandFields = append(brandSection, "fieldset");
  brandFields.id = "brandbrowser-darkmode-brand-fields";
  brandFields.setAttribute("aria-labelledby", brandTitle.id);
  const renderBrand = createFields(brandFields, DARK_SURFACE_PRESETS, (patch, live) => {
    const uuid = brand?.uuid;
    if (!live && uuid) {
      save(() => {
        const config = service.getBrandDefault(uuid);
        if (config) {
          return service.setBrandDefault(uuid, { ...config, ...patch });
        }
        return undefined;
      });
    }
  });

  const sitesSection = append(host, "section");
  sitesSection.hidden = true;
  append(sitesSection, "h3", "darkmode-remembered-sites");
  const actions = append(sitesSection, "div");
  actions.className = "brand-darkmode-site-actions";
  const search = append(actions, "input", "darkmode-search-sites");
  search.type = "search";
  const clear = append(actions, "button", "darkmode-clear-sites");
  clear.type = "button";
  const empty = append(sitesSection, "p", "darkmode-no-sites");
  const table = append(sitesSection, "table");
  const headings = append(append(table, "thead"), "tr");
  for (const key of ["site", "mode", "actions"]) {
    append(headings, "th", "darkmode-column-" + key).scope = "col";
  }
  const rows = append(table, "tbody");
  const status = append(host, "p");
  status.setAttribute("role", "status");

  let brand;
  let sites = [];
  let listRequest = 0;
  let saveTask = Promise.resolve();

  function save(operation) {
    status.hidden = true;
    saveTask = saveTask.then(operation).then(() => {
      status.hidden = true;
      refresh();
    }).catch(() => {
      status.hidden = false;
      refresh();
    });
    return saveTask;
  }

  function renderSites() {
    const query = search.value.trim().toLowerCase();
    const matched = sites.filter(({ siteKey }) => siteKey.toLowerCase().includes(query));
    clear.disabled = !sites.length;
    empty.hidden = Boolean(matched.length);
    table.hidden = !matched.length;
    const uuid = brand?.uuid;
    const fragment = doc.createDocumentFragment();
    for (const { siteKey, config } of matched) {
      const row = append(fragment, "tr");
      const site = {
        brandUuid: uuid,
        userContextId: brand.userContextId,
        siteKey,
        isPrivate: false,
      };
      const heading = append(row, "th");
      heading.textContent = siteKey;
      heading.scope = "row";
      const mode = append(append(row, "td"), "select");
      localize(mode, "darkmode-site-mode", { site: siteKey });
      for (const value of DARK_MODES) {
        const option = append(mode, "option");
        doc.l10n.setAttributes(option, "brandbrowser-darkmode-mode-" + value);
        option.value = value;
      }
      mode.value = config.mode;
      mode.addEventListener("change", () => {
        const value = mode.value;
        save(() => service.setSiteConfig({ ...site, config: { ...config, mode: value } }));
      });
      const reset = append(append(row, "td"), "button", "darkmode-delete-site");
      reset.type = "button";
      reset.addEventListener("click", () => save(() => service.resetSiteConfig(site)));
    }
    rows.replaceChildren(fragment);
  }

  function refresh() {
    const nextBrand = activeBrand(win);
    if (nextBrand?.uuid !== brand?.uuid) {
      sites = [];
      search.value = "";
      rows.replaceChildren();
      renderSites();
    }
    brand = nextBrand;
    const accent = brand?.accent;
    if (/^#[\da-f]{6}$/i.test(accent)) {
      host.style.setProperty("--darkmode-accent", accent);
    } else {
      host.style.removeProperty("--darkmode-accent");
    }
    const privacy = brand?.privacy;
    stealth.checked = Services.prefs.getBoolPref(STEALTH_UNDER_RFP_PREF, true);
    notice.hidden = !privacy?.resistFingerprinting || Boolean(privacy.allowDynamicTheme);
    brandSection.hidden = sitesSection.hidden = !brand;
    const profileConfig = service.getProfileDefault();
    renderProfile(profileConfig);

    const request = ++listRequest;
    if (!brand) {
      return;
    }
    localize(brandTitle, "darkmode-brand-default", { brand: brand.name });
    const config = service.getBrandDefault(brand.uuid);
    inherit.checked = !config;
    brandFields.disabled = !config;
    renderBrand(config ?? profileConfig);
    const { uuid } = brand;
    Promise.resolve().then(() => service.listBrandSites(uuid)).then(result => {
      if (request === listRequest && host.isConnected) {
        sites = result;
        renderSites();
      }
    }).catch(() => {
      if (request === listRequest && host.isConnected) {
        status.hidden = false;
      }
    });
  }

  allow.addEventListener("click", async () => {
    const uuid = brand?.uuid;
    if (uuid) {
      allow.disabled = true;
      try {
        await save(() => BrandCatalog.setBrandPrivacy(uuid, { allowDynamicTheme: true }));
      } finally {
        allow.disabled = false;
      }
    }
  });
  inherit.addEventListener("change", () => {
    const uuid = brand?.uuid;
    const useProfileDefault = inherit.checked;
    if (uuid) {
      save(() => service.setBrandDefault(uuid, useProfileDefault ? null : service.getProfileDefault()));
    }
  });
  search.addEventListener("input", renderSites);
  clear.addEventListener("click", () => {
    const uuid = brand?.uuid;
    if (uuid) {
      save(() => service.clearBrandSites(uuid));
    }
  });

  status.hidden = true;
  localize(status, "darkmode-save-error");
  refresh();
  return refresh;
}

export const BrandPreferences = {
  init(window, document) {
    if (document.getElementById("brandbrowser-settings-brand-bar")) {
      return;
    }
    document.l10n.addResourceIds(["browser/brandbrowser.ftl"]);
    const sheet = document.createElementNS("http://www.w3.org/1999/xhtml", "link");
    sheet.rel = "stylesheet";
    sheet.href = "chrome://browser/content/brandbrowser/brand-preferences.css";
    (document.head ?? document.documentElement).append(sheet);
    const darkModeUI = {};
    Services.scriptloader.loadSubScript(
      "chrome://browser/content/brandbrowser/brand-darkmode-control.js", darkModeUI,
    );
    const refreshBar = contextBar(window, document);
    const refreshDarkMode = () => document.querySelector("brand-dark-mode")?.refresh?.();
    const refresh = () => {
      refreshBar(activeBrand(window));
      document.querySelector("brand-website-privacy")?.refresh?.();
      refreshDarkMode();
    };

    // The redesigned pane manager creates these controls with their groups.
    // Keeping their content in light DOM also exposes every row to Find in Settings.
    for (const [tag, category, mount] of [
      ["brand-website-privacy", "panePrivacy", host => {
        const profile = profileHardeningCard(host);
        const brand = privacyCard(host, window);
        return () => {
          profile();
          return brand();
        };
      }],
      ["brand-image-search", "paneSearch", imageSearchCard],
      ["brand-dark-mode", "paneAppearance", host =>
        darkModeCard(host, window, darkModeUI.createDarkModeFields)],
    ]) {
      window.customElements.define(tag, class extends window.HTMLElement {
        connectedCallback() {
          if (!this.firstElementChild) {
            this.refresh = mount(this);
          } else {
            this.refresh?.();
          }
        }
      });
      if (!Services.prefs.getBoolPref("browser.settings-redesign.enabled", false)) {
        const legacyCategory = category === "paneAppearance" &&
          !document.getElementById("paneAppearance") &&
          !document.getElementById("template-paneAppearance") &&
          !document.getElementById("category-appearance") ? "paneGeneral" : category;
        const legacy = document.createElementNS("http://www.w3.org/1999/xhtml", tag);
        const container = document.getElementById(legacyCategory);
        if (container?.matches("vbox, section, div")) {
          container.prepend(legacy);
          continue;
        }
        legacy.setAttribute("data-category", legacyCategory);
        legacy.hidden = true;
        const main = document.getElementById("mainPrefPane");
        const anchor = main.querySelector(
          `[data-category="${legacyCategory}"], #template-${legacyCategory}, #${legacyCategory}`,
        );
        main.insertBefore(legacy, anchor?.closest("#mainPrefPane > *") ?? null);
      }
    }
    const unsubscribe = typeof BrandCatalog.subscribe === "function"
      ? BrandCatalog.subscribe(topic => {
          if (topic === "brands" || topic === "privacy") {
            refresh();
          }
        })
      : () => {};
    const unsubscribeDarkMode = BrandDarkModeService.onChange(refreshDarkMode);
    Services.obs.addObserver(refresh, "brandbrowser-privacy-changed");
    Services.obs.addObserver(refresh, "stratacat-profile-hardening-changed");
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        refresh();
      }
    });
    window.addEventListener("unload", () => {
      unsubscribe();
      unsubscribeDarkMode();
      Services.obs.removeObserver(refresh, "brandbrowser-privacy-changed");
      Services.obs.removeObserver(refresh, "stratacat-profile-hardening-changed");
    }, { once: true });
    refresh();
    BrandCatalog.init().then(() => {
      if (!window.closed) {
        refresh();
      }
    }).catch(console.error);
  },
};
