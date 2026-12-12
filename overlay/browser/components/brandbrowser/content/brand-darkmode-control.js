/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

"use strict";

const SVG_NS = "http://www.w3.org/2000/svg";

function darkModeSvg(parent, className, viewBox, size, shapes) {
  const { ownerDocument: doc } = parent;
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", className);
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  for (const [tag, attrs] of shapes) {
    const child = doc.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) {
      child.setAttribute(key, String(value));
    }
    svg.append(child);
  }
  parent.append(svg);
  return svg;
}

function darkModeNode(parent, tag, id) {
  const { ownerDocument: doc } = parent;
  const node = doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
  if (id) {
    doc.l10n.setAttributes(node, "brandbrowser-darkmode-" + id);
  }
  parent.append(node);
  return node;
}

function darkModeButton(parent, id, action) {
  const button = darkModeNode(parent, "button", id);
  button.type = "button";
  button.addEventListener("click", action);
  return button;
}

// Shared by the site panel and both default editors in Settings.
var createDarkModeFields = function (root, presets, update) {
  function group(key, id) {
    const row = darkModeNode(root, "div");
    row.className = "brand-darkmode-options";
    row.setAttribute("role", "group");
    row.dataset.field = key;
    const label = darkModeNode(row, "span", id);
    label.id = root.id + "-" + key;
    row.setAttribute("aria-labelledby", label.id);
    return row;
  }

  const modes = group("mode", "mode");
  const modeButtons = ["dynamic", "filter", "native", "off"].map(mode => {
    const button = darkModeButton(modes, "mode-" + mode, () => update({ mode }));
    button.dataset.mode = mode;
    return button;
  });
  const surfaces = group("surface", "surface");
  const swatches = Object.entries(presets).map(([surface, colors]) => {
    const button = darkModeButton(surfaces, "surface-" + surface, () =>
      update({ surface, ...colors }),
    );
    button.dataset.surface = surface;
    button.style.setProperty("--swatch-bg", colors.bgHex);
    button.style.setProperty("--swatch-fg", colors.fgHex);
    return button;
  });

  const colors = group("colors", "custom");
  const colorInputs = [["bgHex", "background"], ["fgHex", "foreground"]].map(([key, id]) => {
    const label = darkModeNode(colors, "label");
    darkModeNode(label, "span", id);
    const input = darkModeNode(label, "input");
    input.type = "color";
    input.name = key;
    const change = live => update({ surface: "custom", [key]: input.value }, live);
    input.addEventListener("input", () => change(true));
    input.addEventListener("change", () => change(false));
    return input;
  });

  function readout(output, value) {
    const safe = Number.isFinite(value) ? value : 100;
    output.ownerDocument.l10n.setAttributes(output, "brandbrowser-darkmode-percent", { value: safe / 100 });
  }

  const sliders = [
    ["brightness", "brightness", 50, 150],
    ["contrast", "contrast", 50, 150],
    ["sepia", "sepia", 0, 100],
    ["grayscale", "grayscale", 0, 100],
    ["imageBrightness", "image-brightness", 50, 100],
  ].map(([key, id, min, max]) => {
    const row = darkModeNode(root, "div");
    row.className = "brand-darkmode-slider";
    const label = darkModeNode(row, "label");
    darkModeNode(label, "span", id);
    const input = darkModeNode(label, "input");
    input.type = "range";
    input.name = key;
    input.min = min;
    input.max = max;
    const output = darkModeNode(row, "span");
    output.setAttribute("aria-hidden", "true");
    const change = live => {
      const value = input.valueAsNumber;
      readout(output, value);
      update({ [key]: value }, live);
    };
    input.addEventListener("input", () => change(true));
    input.addEventListener("change", () => change(false));
    return { input, output };
  });

  const skipLabel = darkModeNode(root, "label");
  const skip = darkModeNode(skipLabel, "input");
  skip.type = "checkbox";
  skip.name = "autoSkipDark";
  darkModeNode(skipLabel, "span", "auto-skip");
  skip.addEventListener("change", () => update({ autoSkipDark: skip.checked }));

  return config => {
    for (const button of modeButtons) {
      button.setAttribute("aria-pressed", String(config.mode === button.dataset.mode));
    }
    for (const button of swatches) {
      button.setAttribute("aria-pressed", String(config.surface === button.dataset.surface));
    }
    for (const input of colorInputs) {
      input.value = config[input.name];
    }
    for (const { input, output } of sliders) {
      const value = config[input.name];
      input.value = value;
      readout(output, value);
    }
    skip.checked = config.autoSkipDark;
  };
};

var BrandDarkModeControl = class {
  constructor(controller, service, presets, actions, popupSet) {
    this.controller = controller;
    this.service = service;
    const { document } = controller;

    this.box = controller.element("div");
    this.box.id = "brandbrowser-darkmode-box";
    const star = document.getElementById("star-button-box");
    if (star?.parentNode === actions) {
      actions.insertBefore(this.box, star);
    } else {
      actions.prepend(this.box);
    }

    this.toggle = darkModeButton(this.box, "toggle-off", () => controller.run(() => this.toggleSite()));
    this.toggle.id = "brandbrowser-darkmode-toggle";
    this.toggle.setAttribute("aria-keyshortcuts", "Alt+Shift+D");
    darkModeSvg(this.toggle, "brand-darkmode-icon brand-darkmode-icon-sun", "0 0 16 16", 14, [
      ["circle", { cx: 8, cy: 8, r: 2.9, fill: "currentColor" }],
      ["path", {
        d: "M8 1.5V3.1M8 12.9V14.5M1.5 8H3.1M12.9 8H14.5M3.4 3.4L4.55 4.55M11.45 11.45L12.6 12.6M12.6 3.4L11.45 4.55M4.55 11.45L3.4 12.6",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": 1.5,
        "stroke-linecap": "round",
      }],
    ]);
    darkModeSvg(this.toggle, "brand-darkmode-icon brand-darkmode-icon-moon", "0 0 16 16", 14, [
      ["path", {
        d: "M13.5 9.5A5.45 5.45 0 0 1 6.5 2.5a5.75 5.75 0 1 0 7 7Z",
        fill: "currentColor",
      }],
      ["path", {
        d: "M12 2.1l.42 1.28 1.28.42-1.28.42-.42 1.28-.42-1.28-1.28-.42 1.28-.42Z",
        fill: "currentColor",
      }],
    ]);

    this.menu = darkModeButton(this.box, "menu", () => this.openPanel());
    this.menu.id = "brandbrowser-darkmode-menu-btn";
    this.menu.setAttribute("aria-haspopup", "dialog");
    this.menu.setAttribute("aria-controls", "brandbrowser-darkmode-panel");
    this.menu.setAttribute("aria-expanded", "false");
    darkModeSvg(this.menu, "brand-darkmode-chevron", "0 0 10 10", 10, [
      ["path", {
        d: "M2 3.5L5 6.75L8 3.5",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": 1.5,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }],
    ]);

    this.panel = document.createXULElement("panel");
    this.panel.id = "brandbrowser-darkmode-panel";
    this.panel.setAttribute("type", "arrow");
    this.panel.setAttribute("role", "dialog");
    this.panel.setAttribute("aria-labelledby", "brandbrowser-darkmode-host");
    popupSet.append(this.panel);

    const body = darkModeNode(this.panel, "div");
    body.className = "brand-darkmode-body";
    const header = darkModeNode(body, "header");
    this.hostname = darkModeNode(header, "strong");
    this.hostname.id = "brandbrowser-darkmode-host";
    this.brand = darkModeNode(header, "span");
    this.brand.className = "brand-darkmode-pill";
    this.privacyStatus = darkModeNode(body, "p");
    this.privacyStatus.id = "brandbrowser-darkmode-privacy-status";
    this.privacyStatus.setAttribute("role", "status");
    const enabledLabel = darkModeNode(body, "label");
    this.enabled = darkModeNode(enabledLabel, "input");
    this.enabled.type = "checkbox";
    this.enabled.id = "brandbrowser-darkmode-enabled";
    this.enabled.addEventListener("change", () => controller.run(() => this.toggleSite()));
    darkModeNode(enabledLabel, "span", "enable-site");

    const fields = darkModeNode(body, "div");
    fields.id = "brandbrowser-darkmode-fields";
    this.renderFields = createDarkModeFields(fields, presets, (patch, live) => this.edit(patch, live));

    const footer = darkModeNode(body, "footer");
    this.reset = darkModeButton(footer, "reset-site", () => controller.run(() => {
      const target = this.target;
      if (target) {
        controller.window.clearTimeout(this.timer);
        this.draft = this.pending = null;
        const { userContextId, brandUuid, siteKey, isPrivate } = target;
        return this.save(() => service.resetSiteConfig({ userContextId, brandUuid, siteKey, isPrivate }));
      }
      return undefined;
    }));
    this.reset.id = "brandbrowser-darkmode-reset-site";
    const settings = darkModeNode(footer, "a", "settings");
    settings.href = "about:preferences#appearance";
    settings.addEventListener("click", event => {
      event.preventDefault();
      this.closePanel();
      controller.window.openPreferences("appearance");
    });

    this.panel.addEventListener("popuphidden", event => {
      if (event.target === this.panel) {
        this.flush();
        this.target = null;
        this.menu.setAttribute("aria-expanded", "false");
      }
    });
    this.unsubscribe = service.onChange(() => this.refresh());
    this.refresh();
  }

  refresh() {
    if (this.controller.destroyed) {
      return;
    }
    const browser = this.controller.browser.selectedBrowser;
    if (this.browser !== browser) {
      this.browser?.removeAttribute("stratacat-forcedark");
      this.browser = browser;
    }
    const state = browser && this.service.getEffectiveConfigForBrowser(browser);
    const eligible = Boolean(state?.eligible);
    const active = Boolean(eligible && state.config.mode !== "off");
    if (browser && browser.hasAttribute("stratacat-forcedark") !== active) {
      browser.toggleAttribute("stratacat-forcedark", active);
    }
    if (this._lastActive !== active) {
      this._lastActive = active;
      this.box.setAttribute("active", String(active));
      this.toggle.setAttribute("active", String(active));
      this.toggle.setAttribute("aria-pressed", String(active));
      this.controller.document.l10n.setAttributes(
        this.toggle,
        active ? "brandbrowser-darkmode-toggle-on" : "brandbrowser-darkmode-toggle-off",
      );
    }
    if (this._lastEligible !== eligible) {
      this._lastEligible = eligible;
      this.toggle.disabled = this.menu.disabled = !eligible;
    }

    if (this.target && !this.matchesTarget(this.target, browser, state)) {
      this.closePanel();
    }
    if (this.target) {
      this.hostname.textContent = state.siteKey;
      const brand = this.controller.brandsByUuid.get(state.brandUuid);
      this.brand.hidden = !brand;
      this.brand.textContent = brand?.name ?? "";
      const config = this.draft?.target === this.target ? this.draft.config : state.config;
      this.renderPrivacyStatus(state.rfpActive, config.mode);
      this.enabled.checked = config.mode !== "off";
      this.reset.disabled = !state.hasSiteRule && this.draft?.target !== this.target;
      this.renderFields(config);
    }
    return state;
  }

  renderPrivacyStatus(rfpActive, mode) {
    this.privacyStatus.hidden = !rfpActive;
    if (rfpActive) {
      const status = mode === "native" ? "native" : mode === "off" ? "off" : "stealth";
      this.controller.document.l10n.setAttributes(this.privacyStatus, "brandbrowser-darkmode-status-" + status);
    }
  }

  matchesTarget(target, browser, state) {
    return state?.eligible && target.browser === browser && target.siteKey === state.siteKey &&
      target.brandUuid === state.brandUuid && target.userContextId === state.userContextId;
  }

  openPanel() {
    const state = this.refresh();
    if (!state?.eligible || this.target) {
      return;
    }
    this.target = {
      browser: this.browser,
      userContextId: state.userContextId,
      brandUuid: state.brandUuid,
      siteKey: state.siteKey,
      isPrivate: state.isPrivate,
    };
    this.refresh();
    this.menu.setAttribute("aria-expanded", "true");
    this.panel.openPopup(this.menu, "after_end");
  }

  closePanel() {
    if (this.target) {
      this.flush();
      this.target = null;
      this.panel.hidePopup();
    }
  }

  toggleSite() {
    const state = this.refresh();
    if (!state?.eligible) {
      return undefined;
    }
    const browser = this.browser;
    this.flush();
    return this.save(() => {
      const current = this.service.getEffectiveConfigForBrowser(browser);
      if (current?.eligible && current.siteKey === state.siteKey && current.brandUuid === state.brandUuid) {
        return this.service.toggleSiteForBrowser(browser);
      }
      return undefined;
    });
  }

  edit(patch, live) {
    const target = this.target;
    if (!target) {
      return;
    }
    const state = this.service.getEffectiveConfigForBrowser(target.browser);
    if (!this.matchesTarget(target, this.controller.browser.selectedBrowser, state)) {
      this.refresh();
      return;
    }
    const base = this.draft?.target === target ? this.draft.config : state.config;
    const config = { ...base, ...patch };
    const previewRevision = this.service.previewSiteConfigWithRevision({
      browser: target.browser, siteKey: target.siteKey, config,
    })?.revision;
    this.draft = this.pending = { target, config, previewRevision };
    this.renderPrivacyStatus(state.rfpActive, config.mode);
    this.enabled.checked = config.mode !== "off";
    this.reset.disabled = false;
    this.renderFields(config);
    this.controller.window.clearTimeout(this.timer);
    if (live) {
      this.timer = this.controller.window.setTimeout(() => this.flush(), 250);
    } else {
      this.flush();
    }
  }

  flush() {
    this.controller.window.clearTimeout(this.timer);
    const draft = this.pending;
    this.pending = null;
    if (!draft) {
      return;
    }
    const { browser, ...site } = draft.target;
    const saving = this.save(
      () => this.service.setSiteConfig({ ...site, config: draft.config, previewRevision: draft.previewRevision }),
      () => {
        if (this.draft === draft) {
          this.draft = null;
        }
      },
    );
    this.controller.run(() => saving);
  }

  save(operation, settled) {
    const saving = (this.saveTask ?? Promise.resolve()).then(operation).finally(() => {
      settled?.();
      this.refresh();
    });
    this.saveTask = saving.catch(() => {});
    return saving;
  }

  destroy() {
    this.unsubscribe();
    this.closePanel();
    this.browser?.removeAttribute("stratacat-forcedark");
    this.box.remove();
    this.panel.remove();
  }
};
