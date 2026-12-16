/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

"use strict";

const { BrandCatalog, BRAND_COLOR_PALETTE, nextBrandPaletteAccent } = ChromeUtils.importESModule(
  "resource:///modules/brandbrowser/BrandCatalog.sys.mjs",
);
const { validateOriginPatterns } = ChromeUtils.importESModule(
  "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs",
);
const SWATCH_LABELS = [
  "color-violet", "color-cyan", "color-pink", "color-emerald",
  "color-orange", "color-blue", "color-rose", "color-yellow",
];

var BrandDialogs = class {
  constructor(controller) {
    this.controller = controller;
  }

  get isOpen() {
    return Boolean(this.dialog?.open);
  }

  createDialog(titleId) {
    if (this.isOpen || this.controller.destroyed) {
      return null;
    }
    const { controller } = this;
    const dialog = controller.element("dialog", "brandbrowser-dialog");
    const title = controller.label(controller.element("h1"), titleId);
    title.id = "brandbrowser-dialog-title";
    dialog.setAttribute("aria-labelledby", title.id);
    const error = controller.label(controller.element("p", "brandbrowser-error"), "error");
    error.setAttribute("role", "alert");
    error.hidden = true;
    dialog.append(title, error);
    dialog.addEventListener("cancel", event => {
      if (dialog.dataset.busy) {
        event.preventDefault();
      }
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (this.dialog === dialog) {
        this.dialog = null;
        this.error = null;
      }
    }, { once: true });
    this.dialog = dialog;
    this.error = error;
    return dialog;
  }

  show(dialog) {
    this.controller.document.body.append(dialog);
    dialog.showModal();
  }

  showError(id = "error") {
    if (!this.isOpen) {
      const dialog = this.createDialog("error-title");
      if (!dialog) {
        return;
      }
      dialog.append(this.actions(this.controller.button("ok", () => dialog.close())));
      this.show(dialog);
    }
    this.controller.label(this.error, id);
    this.error.hidden = false;
  }

  actions(...buttons) {
    const actions = this.controller.element("div", "brandbrowser-dialog-actions");
    actions.append(...buttons);
    return actions;
  }

  field(id, control, args) {
    const { controller } = this;
    const label = controller.element("label", "brandbrowser-field");
    label.append(controller.label(controller.element("span"), id, args), control);
    return label;
  }

  input(type, value = "", maxLength) {
    const input = this.controller.element("input");
    input.type = type;
    input.value = value;
    if (maxLength) {
      input.maxLength = maxLength;
    }
    return input;
  }

  select(options, value) {
    const { controller } = this;
    const select = controller.element("select");
    for (const [id, optionValue, symbol] of options) {
      const option = controller.element("option");
      option.value = optionValue;
      if (symbol) {
        option.textContent = symbol;
      } else {
        controller.label(option, id);
      }
      select.append(option);
    }
    select.value = options.some(option => option[1] === value) ? value : options[0][1];
    return select;
  }

  section(id) {
    const { controller } = this;
    const fieldset = controller.element("fieldset", "brandbrowser-fieldset");
    fieldset.append(controller.label(controller.element("legend"), id));
    return fieldset;
  }

  async submit(dialog, button, cancel, fields, operation) {
    if (dialog.dataset.busy) {
      return;
    }
    this.error.hidden = true;
    dialog.dataset.busy = "true";
    fields.disabled = button.disabled = cancel.disabled = true;
    try {
      if (await operation() !== false) {
        dialog.close();
      }
    } catch {
      if (dialog.open) {
        this.showError();
      }
    } finally {
      delete dialog.dataset.busy;
      fields.disabled = button.disabled = cancel.disabled = false;
    }
  }

  openPrivacyOnboarding(presetIds, apply) {
    const dialog = this.createDialog("onboarding-title");
    if (!dialog) {
      return false;
    }
    const { controller } = this;
    dialog.append(controller.label(controller.element("p"), "onboarding-intro"));
    const select = this.select(presetIds.map(id => ["preset-" + id, id]), "airgap");
    const description = controller.element("p");
    const describe = () => controller.label(description, "preset-" + select.value + "-description");
    describe();
    select.addEventListener("change", describe);
    dialog.append(this.field("onboarding-preset", select), description);
    dialog.append(this.actions(
      controller.button("onboarding-dismiss", () => dialog.close()),
      controller.button("onboarding-apply", () => dialog.close(select.value)),
    ));
    dialog.addEventListener("close", () => apply(dialog.returnValue || "airgap"), { once: true });
    this.show(dialog);
    return true;
  }

  openEditor(brand) {
    const { controller } = this;
    let brandUuid = brand?.uuid;
    const dialog = this.createDialog(brand ? "edit-title" : "create-title");
    if (!dialog) {
      return;
    }
    dialog.classList.add("brandbrowser-editor");
    const form = controller.element("form");
    const fields = controller.element("fieldset", "brandbrowser-dialog-body");
    const identity = this.section("identity-section");
    const name = this.input("text", brand?.name, 80);
    name.required = true;
    name.autofocus = true;
    name.addEventListener("input", () => name.setCustomValidity(""));
    const group = this.input("text", brand?.group, 60);
    const initialIcon = controller.profileBadgeText(brand, "");
    const icon = this.select([
      ["icon-monogram", ""], [null, "★", "★"], [null, "◆", "◆"],
      [null, "✿", "✿"], [null, "✦", "✦"], [null, "●", "●"],
    ], initialIcon);
    if (initialIcon && !icon.value) {
      const option = controller.element("option");
      option.value = option.textContent = initialIcon;
      icon.add(option);
      icon.value = initialIcon;
    }
    const initialColor = brand ? controller.accent(brand) : nextBrandPaletteAccent(controller.brands);
    const color = this.input("text", initialColor, 7);
    color.pattern = "#[0-9a-fA-F]{6}";
    color.required = true;
    color.spellcheck = false;
    const colorPicker = controller.label(this.input("color", initialColor), "color-picker");
    let colorEdited = false;
    const setColor = hex => {
      color.value = colorPicker.value = hex.toLowerCase();
      updateAvatar();
    };
    color.addEventListener("input", () => {
      colorEdited = true;
      if (/^#[\da-f]{6}$/i.test(color.value)) {
        colorPicker.value = color.value.toLowerCase();
      }
    });
    colorPicker.addEventListener("input", () => {
      colorEdited = true;
      setColor(colorPicker.value);
    });
    const colorInputs = controller.element("div", "brandbrowser-color-inputs");
    colorInputs.append(this.field("custom-color", color), colorPicker);
    const colorOptions = controller.element("div", "brandbrowser-swatches");
    for (const [index, hex] of BRAND_COLOR_PALETTE.entries()) {
      const swatch = controller.button(SWATCH_LABELS[index], () => {
        colorEdited = true;
        setColor(hex);
      }, "brandbrowser-swatch");
      swatch.style.setProperty("--brandbrowser-swatch", hex);
      colorOptions.append(swatch);
    }

    const photo = this.input("file");
    photo.accept = "image/png,image/jpeg,image/webp,image/gif,image/avif";
    let avatar = brand?.avatar ?? "";
    let photoPending;
    const avatarPreview = controller.element("div", "brandbrowser-avatar-preview");
    const updateAvatar = () => {
      avatarPreview.replaceChildren(controller.avatar({
        name: name.value, icon: icon.value, accent: color.value, avatar,
      }));
    };
    const removePhoto = controller.button("remove-photo", () => {
      photo.value = "";
      photoPending = null;
      avatar = "";
      updateAvatar();
    });
    photo.addEventListener("change", () => {
      const file = photo.files[0];
      if (!file) {
        return;
      }
      const pending = this.readPhoto(file);
      photoPending = pending;
      pending.then(png => {
        if (photoPending === pending && dialog.open) {
          avatar = png;
          updateAvatar();
        }
      }).catch(() => {
        if (photoPending === pending && dialog.open) {
          photo.value = "";
          this.showError("photo-error");
        }
      }).finally(() => {
        if (photoPending === pending) {
          photoPending = null;
        }
      });
    });
    for (const field of [name, icon, color]) {
      field.addEventListener("input", updateAvatar);
    }
    updateAvatar();
    const photoRow = controller.element("div", "brandbrowser-photo-row");
    photoRow.append(avatarPreview, this.field("photo", photo), removePhoto);
    identity.append(this.field("name", name), this.field("group", group),
      this.field("icon", icon), colorInputs, colorOptions, photoRow);

    const social = this.socialEditor(brand?.socialTemplates ?? []);
    const paths = this.section("folder-section");
    const upload = this.folderField("upload-dir", brand?.uploadDir);
    const download = this.folderField("download-dir", brand?.downloadDir);
    paths.append(upload.field, download.field);
    const privacy = brand && (brand.privacy ?? BrandCatalog.getCachedBrandPrivacy(brand.uuid));
    const route = this.routeEditor(brand?.route, privacy);

    const agent = this.section("agent-section");
    const agentEnabled = this.input("checkbox");
    agentEnabled.name = "agentAllowed";
    agentEnabled.checked = brand?.agentAllowed === true;
    const agentEnabledField = this.field("agent-allowed", agentEnabled);
    agentEnabledField.classList.add("brandbrowser-checkbox");
    const allowProfilePasswords = this.input("checkbox");
    allowProfilePasswords.name = "allowProfilePasswords";
    allowProfilePasswords.checked = brand?.allowProfilePasswords === true;
    const allowProfilePasswordsField = this.field("agent-allow-profile-passwords", allowProfilePasswords);
    allowProfilePasswordsField.classList.add("brandbrowser-checkbox");
    const inputProfile = controller.element("select");
    inputProfile.name = "inputProfile";
    for (const [val, labelKey] of [
      ["instant", "agent-input-profile-instant"],
      ["natural", "agent-input-profile-natural"],
    ]) {
      const opt = controller.label(controller.element("option"), labelKey);
      opt.value = val;
      inputProfile.append(opt);
    }
    inputProfile.value = brand?.inputProfile === "natural" ? "natural" : "instant";
    const allowedOrigins = controller.element("textarea");
    allowedOrigins.name = "allowedOrigins";
    allowedOrigins.value = (brand?.allowedOrigins ?? []).join("\n");
    allowedOrigins.rows = 4;
    allowedOrigins.spellcheck = false;
    const originError = controller.element("p", "brandbrowser-error");
    originError.setAttribute("role", "alert");
    originError.hidden = true;
    allowedOrigins.addEventListener("input", () => {
      originError.hidden = true;
    });
    const updateAllowedOrigins = () => {
      allowedOrigins.disabled = !agentEnabled.checked;
      allowProfilePasswords.disabled = !agentEnabled.checked;
      inputProfile.disabled = !agentEnabled.checked;
      if (allowedOrigins.disabled) {
        originError.hidden = true;
      }
    };
    agentEnabled.addEventListener("change", updateAllowedOrigins);
    updateAllowedOrigins();
    const agentGlobalHint = controller.label(
      controller.element("p", "brandbrowser-field-note"),
      "agent-global-hint",
    );
    const openGlobalSettings = controller.button("agent-open-global-settings", () => {
      try {
        controller.window.openPreferences?.("general-tabs");
      } catch {
        try {
          controller.window.openTrustedLinkIn?.("about:preferences#general", "tab");
        } catch {}
      }
      dialog.close();
    }, "brandbrowser-agent-global-link");
    agent.append(
      agentEnabledField,
      allowProfilePasswordsField,
      this.field("agent-input-profile", inputProfile),
      this.field("agent-allowed-origins", allowedOrigins),
      originError,
      agentGlobalHint,
      openGlobalSettings,
    );

    fields.append(identity, social.field, paths, route.field, route.safeguards, agent);
    const cancel = controller.button("cancel", () => dialog.close());
    const save = controller.label(controller.element("button", "brandbrowser-primary"), "save");
    save.type = "submit";
    form.append(fields, this.actions(cancel, save));
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (!name.value.trim()) {
        controller.document.l10n.formatValue("brandbrowser-name-required").then(message => {
          if (dialog.open && !name.value.trim()) {
            name.setCustomValidity(message);
            name.reportValidity();
          }
        });
        return;
      }
      let origins = brand?.allowedOrigins ?? [];
      if (agentEnabled.checked) {
        origins = allowedOrigins.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        const validation = validateOriginPatterns(origins);
        if (!validation.ok) {
          originError.textContent = validation.invalid.map(({ pattern, reason }) =>
            `"${pattern}". ${reason}`
          ).join(" ");
          originError.hidden = false;
          allowedOrigins.focus();
          return;
        }
      }
      const routeValue = route.getValue();
      if (!routeValue) {
        this.showError("route-file-required");
        return;
      }
      const draft = {
        name: name.value.trim(),
        group: group.value.trim(),
        icon: icon.value,
        uploadDir: upload.value,
        downloadDir: download.value,
        socialTemplates: social.getValue(),
        route: routeValue,
        ...(routeValue.type !== "direct" && { privacy: route.getPrivacy() }),
        agentAllowed: agentEnabled.checked,
        allowProfilePasswords: allowProfilePasswords.checked,
        inputProfile: inputProfile.value === "natural" ? "natural" : "instant",
        allowedOrigins: origins,
      };
      // Let the catalog choose the default at save time across all windows.
      if (brand || colorEdited) {
        draft.accent = color.value.toLowerCase();
      }
      const pending = photoPending;
      this.submit(dialog, save, cancel, fields, async () => {
        let options;
        const provenance = brand?.vpnProvenance;
        const direct = routeValue.type === "direct";
        if (provenance?.vpnBoundSince != null &&
            (direct ? brand.route?.type !== "direct" : !routeValue.failClosed &&
              (brand.route?.type === "direct" || brand.route?.failClosed !== false))) {
          const decision = await this.confirmVpnDowngrade(dialog, brand, direct);
          if (!decision || !dialog.open) {
            return false;
          }
          const expectedRevision = provenance.policyRevision;
          if (decision.wipe) {
            try {
              await controller.backend.wipeBrandDataAndChangeRoute(brand.uuid, draft.route, { expectedRevision });
            } catch {
              this.showError("vpn-wipe-error");
              return false;
            }
            await controller.refreshBrands();
            return true;
          }
          options = { vpnDowngradeConsent: {
            action: direct ? "keep_data_expose_ip" : "disable_kill_switch",
            expectedRevision,
            confirmedBrandName: decision.confirmedBrandName,
          } };
        }
        draft.avatar = pending ? await pending : avatar;
        await Promise.all(draft.socialTemplates.map(async template => {
          if (!template.title && social.ids.has(template.id)) {
            template.title = await controller.document.l10n.formatValue(
              "brandbrowser-template-" + template.id
            );
          }
        }));
        const saved = await controller.backend.saveBrand(draft, brandUuid, options);
        if (!brandUuid && saved?.uuid) {
          // A retry after a refresh or switch failure must edit the saved brand.
          brandUuid = saved.uuid;
          setColor(controller.accent(saved));
          controller.label(dialog.firstElementChild, "edit-title");
        }
        await controller.refreshBrands();
        if (!brand && brandUuid) {
          controller.switchBrand(brandUuid);
        }
      });
    });
    dialog.append(form);
    this.show(dialog);
  }

  confirmVpnDowngrade(editor, brand, direct) {
    const { controller } = this;
    const modal = controller.element("dialog", "brandbrowser-dialog");
    const title = controller.label(controller.element("h1"), "vpn-downgrade-title");
    title.id = "brandbrowser-vpn-downgrade-title";
    modal.setAttribute("aria-labelledby", title.id);
    const warning = controller.label(controller.element("p"), "vpn-downgrade-warning");
    warning.id = "brandbrowser-vpn-downgrade-warning";
    modal.setAttribute("aria-describedby", warning.id);
    const typed = this.input("text");
    typed.autocomplete = "off";
    const label = this.field("vpn-downgrade-name", typed, { brand: brand.name });
    let decision = null;
    const keep = controller.button("vpn-keep-protection", () => modal.close(), "brandbrowser-primary");
    keep.autofocus = true;
    const expose = controller.button(direct ? "vpn-expose-ip" : "vpn-disable-switch", () => {
      if (typed.value === brand.name) {
        decision = { confirmedBrandName: typed.value };
        modal.close();
      }
    }, "brandbrowser-danger");
    expose.disabled = true;
    typed.addEventListener("input", () => { expose.disabled = typed.value !== brand.name; });
    const actions = this.actions(keep);
    if (direct) {
      actions.append(controller.button("vpn-wipe-switch", () => {
        decision = { wipe: true };
        modal.close();
      }));
    }
    actions.append(expose);
    modal.append(title, warning);
    if (direct) {
      modal.append(controller.label(controller.element("p"), "vpn-wipe-description"));
    }
    modal.append(label, actions);
    const closeWithEditor = () => modal.close();
    editor.addEventListener("close", closeWithEditor);
    return new Promise(resolve => {
      modal.addEventListener("close", () => {
        editor.removeEventListener("close", closeWithEditor);
        modal.remove();
        resolve(decision);
      }, { once: true });
      this.show(modal);
      keep.focus();
    });
  }

  async readPhoto(file) {
    const { controller } = this;
    if (file.size > 8 * 1024 * 1024 ||
        !/^image\/(png|jpeg|webp|gif|avif)$/.test(file.type)) {
      throw new Error("Unsupported profile photo");
    }
    const bitmap = await controller.window.createImageBitmap(file);
    try {
      const canvas = controller.element("canvas");
      canvas.width = canvas.height = 128;
      const size = Math.min(bitmap.width, bitmap.height);
      canvas.getContext("2d").drawImage(bitmap,
        (bitmap.width - size) / 2, (bitmap.height - size) / 2, size, size,
        0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/png");
    } finally {
      bitmap.close();
    }
  }

  socialEditor(existing) {
    const { controller } = this;
    const field = this.section("social-section");
    const templates = [
      ["meta", "https://business.facebook.com/"],
      ["instagram", "https://www.instagram.com/"],
      ["x", "https://x.com/"],
      ["tiktok", "https://www.tiktok.com/"],
      ["linkedin", "https://www.linkedin.com/"],
      ["youtube", "https://studio.youtube.com/"],
      ["gmail", "https://mail.google.com/"],
    ];
    const controls = templates.map(([id, url]) => {
      const current = existing.find(template => template.id === id);
      const row = controller.element("div", "brandbrowser-social-row");
      const enable = this.input("checkbox");
      enable.checked = Boolean(current);
      const handle = controller.label(this.input("text", current?.expectedHandle, 120), "expected-handle");
      handle.disabled = !enable.checked;
      handle.spellcheck = false;
      enable.addEventListener("change", () => {
        handle.disabled = !enable.checked;
      });
      const label = this.field("template-" + id, enable);
      label.classList.add("brandbrowser-checkbox");
      row.append(label, handle);
      field.append(row);
      return { id, url, enable, handle };
    });
    return {
      field,
      ids: new Set(controls.map(control => control.id)),
      getValue() {
        return [
          ...existing.filter(template => !controls.some(control => control.id === template.id)),
          ...controls.filter(control => control.enable.checked).map(({ id, url, handle }) => ({
            ...existing.find(template => template.id === id),
            id, url, expectedHandle: handle.value.trim(),
          })),
        ];
      },
    };
  }

  folderField(id, path) {
    const { controller } = this;
    const field = controller.element("div", "brandbrowser-path-field");
    const input = this.input("text", path);
    input.readOnly = true;
    const choose = controller.button("browse", () => controller.run(async () => {
      const directory = await controller.pickFile(id, { folder: true });
      if (directory && input.isConnected) {
        input.value = directory.path;
      }
    }));
    const clear = controller.button("reset-folder", () => {
      input.value = "";
    });
    const buttons = controller.element("div", "brandbrowser-inline-actions");
    buttons.append(choose, clear);
    field.append(this.field(id, input), buttons);
    return { field, get value() { return input.value; } };
  }

  routeEditor(existing, privacy = {}) {
    existing ??= {};
    const { controller } = this;
    const field = this.section("route-section");
    const type = this.select([
      ["route-direct", "direct"], ["route-wireguard", "wireguard"], ["route-openvpn", "openvpn"],
      ["route-socks5", "socks5"], ["route-http", "http"],
    ], existing.type);
    const host = this.input("text", existing.host, 253);
    host.spellcheck = false;
    host.pattern = "[a-zA-Z0-9:.\\-\\[\\]]+";
    const port = this.input("number", existing.port ?? "");
    port.min = "1";
    port.max = "65535";
    port.step = "1";
    const proxy = controller.element("div", "brandbrowser-proxy-fields");
    proxy.append(this.field("proxy-host", host), this.field("proxy-port", port));

    const config = controller.element("div", "brandbrowser-config-field");
    const configName = controller.element("span");
    configName.setAttribute("aria-live", "polite");
    const files = new Map();
    const extension = { wireguard: ".conf", openvpn: ".ovpn" };
    const importConfig = controller.button("import-config", () => controller.run(async () => {
      const mode = type.value;
      const file = await controller.pickFile("import-config", { extension: extension[mode] });
      if (file && type.isConnected) {
        if (!file.leafName.toLowerCase().endsWith(extension[mode])) {
          this.showError("route-file-error");
          return;
        }
        files.set(mode, file);
        update();
      }
    }));
    config.append(importConfig, configName);
    const failClosed = this.input("checkbox");
    failClosed.checked = type.value === "direct" || existing.failClosed !== false;
    const failClosedField = this.field("fail-closed", failClosed);
    failClosedField.classList.add("brandbrowser-checkbox");

    const safeguards = this.section("vpn-safeguards");
    const addCheck = (id, checked, locked) => {
      const input = this.input("checkbox");
      input.checked = checked;
      input.disabled = locked;
      const label = this.field(id, input);
      label.classList.add("brandbrowser-checkbox");
      safeguards.append(label);
      return input;
    };
    safeguards.append(controller.label(controller.element("strong"), "vpn-enforced"));
    const killSwitch = addCheck("vpn-kill-switch", failClosed.checked, true);
    addCheck("vpn-webrtc", true, true);
    addCheck("vpn-private-network", true, true);
    addCheck("vpn-geolocation", true, true);
    safeguards.append(controller.label(controller.element("strong"), "vpn-recommended"));
    const recommend = type.value === "direct";
    const fpi = addCheck("vpn-fpi", recommend || !!privacy?.strictFirstPartyIsolation, false);
    const beacon = addCheck("vpn-beacon", recommend || !!privacy?.mockBeaconApi, false);
    const fingerprinting = addCheck("vpn-fingerprinting",
      recommend || !!(privacy?.resistFingerprinting && privacy?.spoofTimezoneUtc), false);
    // Preferences allows the two settings to differ. Preserve that choice until edited.
    fingerprinting.indeterminate = !recommend &&
      !!privacy?.resistFingerprinting !== !!privacy?.spoofTimezoneUtc;
    failClosed.addEventListener("change", () => { killSwitch.checked = failClosed.checked; });

    const update = () => {
      const mode = type.value;
      safeguards.hidden = mode === "direct";
      proxy.hidden = mode !== "socks5" && mode !== "http";
      host.disabled = port.disabled = proxy.hidden;
      host.required = port.required = !proxy.hidden;
      config.hidden = !extension[mode];
      failClosedField.hidden = mode === "direct";
      const file = files.get(mode);
      if (file) {
        configName.removeAttribute("data-l10n-id");
        configName.textContent = file.leafName;
      } else {
        controller.label(configName, existing.type === mode && existing.configId ?
          "route-config-present" : "route-config-empty");
      }
    };
    type.addEventListener("change", update);
    field.append(this.field("route-type", type), config, proxy, failClosedField);
    update();

    return {
      field,
      safeguards,
      getPrivacy() {
        return {
          strictFirstPartyIsolation: fpi.checked,
          mockBeaconApi: beacon.checked,
          resistFingerprinting: fingerprinting.indeterminate ? !!privacy?.resistFingerprinting : fingerprinting.checked,
          spoofTimezoneUtc: fingerprinting.indeterminate ? !!privacy?.spoofTimezoneUtc : fingerprinting.checked,
        };
      },
      getValue() {
        const mode = type.value;
        const route = { type: mode, failClosed: !failClosedField.hidden && failClosed.checked };
        if (!config.hidden) {
          const configFile = files.get(mode);
          if (configFile) {
            route.configFile = configFile;
          } else if (existing.type === mode && existing.configId) {
            route.configId = existing.configId;
          } else {
            return null;
          }
        }
        if (!proxy.hidden) {
          route.host = host.value.trim();
          route.port = Number(port.value);
        }
        return route;
      },
    };
  }

  brandOption(brand) {
    const { controller } = this;
    const option = controller.element("button", "brandbrowser-brand-option");
    option.type = "button";
    const labels = controller.element("span", "brandbrowser-option-labels");
    const name = controller.element("span");
    name.textContent = brand.name;
    labels.append(name);
    if (brand.group) {
      const group = controller.element("small");
      group.textContent = brand.group;
      labels.append(group);
    }
    option.append(controller.avatar(brand), labels);
    return option;
  }

  normalize(text) {
    return text.normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase();
  }

  matchScore(brand, query) {
    const name = this.normalize(brand.name);
    const group = this.normalize(brand.group ?? "");
    const handles = (brand.socialTemplates ?? [])
      .map(template => this.normalize(template.expectedHandle ?? "")).join(" ");
    const haystack = [name, group, handles].join(" ");
    let score = 0;
    for (const term of query) {
      if (name.startsWith(term)) {
        continue;
      }
      if (haystack.includes(term)) {
        score += 10 + haystack.indexOf(term);
        continue;
      }
      let position = 0;
      for (const character of term) {
        const index = haystack.indexOf(character, position);
        if (index === -1) {
          return Infinity;
        }
        score += 30 + index - position;
        position = index + 1;
      }
    }
    return score;
  }

  openQuickSwitcher() {
    const { controller } = this;
    const dialog = this.createDialog("switch-title");
    if (!dialog) {
      return;
    }
    const input = controller.label(this.input("search"), "switch-input");
    input.autofocus = true;
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", "brandbrowser-switch-results");
    input.setAttribute("aria-expanded", "true");
    const results = controller.element("div", "brandbrowser-brand-results");
    results.id = "brandbrowser-switch-results";
    results.setAttribute("role", "listbox");
    const empty = controller.label(controller.element("p", "brandbrowser-empty"), "switch-empty");
    empty.setAttribute("role", "status");
    let highlighted = 0;
    const highlight = index => {
      highlighted = index;
      input.removeAttribute("aria-activedescendant");
      for (const [i, option] of Array.from(results.children).entries()) {
        option.setAttribute("aria-selected", String(i === index));
        if (i === index) {
          input.setAttribute("aria-activedescendant", option.id);
          option.scrollIntoView({ block: "nearest" });
        }
      }
    };
    const render = () => {
      const query = this.normalize(input.value).trim().split(/\s+/).filter(Boolean);
      const matches = controller.rail.orderedBrands
        .map(brand => ({ brand, score: this.matchScore(brand, query) }))
        .filter(match => Number.isFinite(match.score))
        .sort((a, b) => a.score - b.score);
      results.replaceChildren(...matches.map(({ brand }, index) => {
        const option = this.brandOption(brand);
        option.id = "brandbrowser-switch-result-" + index;
        option.setAttribute("role", "option");
        option.tabIndex = -1;
        option.addEventListener("click", () => {
          dialog.close();
          controller.run(() => controller.switchBrand(brand.uuid));
        });
        return option;
      }));
      empty.hidden = matches.length > 0;
      highlight(0);
    };
    input.addEventListener("input", render);
    input.addEventListener("keydown", event => {
      const count = results.childElementCount;
      if (!count || event.isComposing) {
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        highlight((highlighted + (event.key === "ArrowDown" ? 1 : count - 1)) % count);
      } else if (event.key === "Enter") {
        event.preventDefault();
        results.children[highlighted].click();
      }
    });
    dialog.append(input, results, empty, this.actions(controller.button("cancel", () => dialog.close())));
    this.show(dialog);
    render();
  }

  async chooseExternalLink(url) {
    while (this.isOpen) {
      await new Promise(resolve => this.dialog.addEventListener("close", resolve, { once: true }));
    }
    const { controller } = this;
    const dialog = this.createDialog("external-title");
    if (!dialog) {
      return null;
    }
    const address = controller.element("p", "brandbrowser-external-address");
    address.textContent = url;
    const results = controller.element("div", "brandbrowser-brand-results");
    let selected = null;
    for (const brand of controller.rail.orderedBrands) {
      const option = this.brandOption(brand);
      if (brand.uuid === controller.active_brand_uuid) {
        option.autofocus = true;
      }
      option.addEventListener("click", () => {
        selected = brand.uuid;
        dialog.close();
      });
      results.append(option);
    }
    if (!results.childElementCount) {
      results.append(controller.label(controller.element("p", "brandbrowser-empty"), "external-empty"));
    }
    dialog.append(address, results, this.actions(controller.button("cancel", () => dialog.close())));
    return new Promise(resolve => {
      dialog.addEventListener("close", () => resolve(selected), { once: true });
      this.show(dialog);
    });
  }

  confirmDelete(brand) {
    const { controller } = this;
    const dialog = this.createDialog("delete-title");
    if (!dialog) {
      return;
    }
    const identity = controller.element("div", "brandbrowser-delete-identity");
    const name = controller.element("strong");
    name.textContent = brand.name;
    identity.append(controller.avatar(brand), name);
    const summary = controller.label(controller.element("p"), "delete-summary", {
      count: controller.openTabCount(brand),
    });
    const form = controller.element("form");
    const fields = controller.element("fieldset", "brandbrowser-dialog-body");
    const confirmation = this.input("text");
    confirmation.autofocus = true;
    confirmation.required = true;
    const label = this.field("delete-confirm-name", confirmation);
    fields.append(label);
    const cancel = controller.button("cancel", () => dialog.close());
    const remove = controller.label(controller.element("button", "brandbrowser-danger"), "delete-submit");
    remove.type = "submit";
    remove.disabled = true;
    const matches = () => confirmation.value.trim() === brand.name.trim();
    confirmation.addEventListener("input", () => {
      remove.disabled = !matches();
    });
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (matches()) {
        this.submit(dialog, remove, cancel, fields, async () => {
          await controller.backend.deleteBrand(brand.uuid);
          await controller.refreshBrands();
        });
      }
    });
    form.append(fields, this.actions(cancel, remove));
    dialog.append(identity, summary, form);
    this.show(dialog);
  }

  destroy() {
    if (this.dialog?.open) {
      this.dialog.close();
    }
    this.dialog?.remove();
  }
};
