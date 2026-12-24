export const UI_MODES = Object.freeze(["dynamic", "filter", "off"]);

export const UI_SLIDERS = Object.freeze({
  brightness: Object.freeze({ label: "Brightness", min: 50, max: 150 }),
  contrast: Object.freeze({ label: "Contrast", min: 50, max: 150 }),
  sepia: Object.freeze({ label: "Sepia", min: 0, max: 100 }),
  grayscale: Object.freeze({ label: "Grayscale", min: 0, max: 100 }),
  imageBrightness: Object.freeze({ label: "Image brightness", min: 50, max: 100 }),
});

export const SURFACE_LABELS = Object.freeze({
  midnight: "Midnight",
  obsidian: "Obsidian",
  amoled: "AMOLED",
  slate: "Slate",
  warm: "Warm",
});

const CONFIG_KEYS = Object.freeze([
  "mode",
  "surface",
  "bgHex",
  "fgHex",
  "brightness",
  "contrast",
  "sepia",
  "grayscale",
  "imageBrightness",
  "autoSkipDark",
]);

const MODE_LABELS = Object.freeze({
  dynamic: "Dynamic",
  filter: "Filter",
  off: "Off",
});

let editorSerial = 0;

function ownerDocumentFor(root) {
  const doc = root && root.ownerDocument;
  if (!doc || typeof doc.createElement !== "function") {
    throw new TypeError("createDarkModeEditor requires a DOM root");
  }
  return doc;
}

function createNode(root, tag, className, text) {
  const node = ownerDocumentFor(root).createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function appendNode(parent, tag, className, text) {
  const node = createNode(parent, tag, className, text);
  parent.append(node);
  return node;
}

function setData(node, key, value) {
  if (node.dataset) {
    node.dataset[key] = value;
  }
  node.setAttribute("data-" + key, value);
}

function setStyleProperty(node, key, value) {
  if (node.style && typeof node.style.setProperty === "function") {
    node.style.setProperty(key, value);
  } else if (node.style) {
    node.style[key] = value;
  }
}

function titleCase(value) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function percentText(value) {
  const safe = Number.isFinite(value) ? Math.round(value) : 100;
  return String(safe) + "%";
}

function rangeValue(input) {
  if (Number.isFinite(input.valueAsNumber)) {
    return input.valueAsNumber;
  }
  const parsed = Number(input.value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function setDisabled(control, disabled) {
  control.disabled = disabled;
  control.setAttribute("aria-disabled", String(disabled));
}

export function createDarkModeEditor(root, presets, onUpdate) {
  if (!root) {
    throw new TypeError("createDarkModeEditor requires a root element");
  }
  const update = typeof onUpdate === "function" ? onUpdate : () => {};
  const baseId = root.id || "darkmode-editor-" + String(++editorSerial);
  const controls = [];

  function control(node) {
    controls.push(node);
    return node;
  }

  function group(key, labelText) {
    const row = appendNode(root, "div", "brand-darkmode-options");
    row.setAttribute("role", "group");
    setData(row, "field", key);
    const label = appendNode(row, "span", "brand-darkmode-group-label", labelText);
    label.id = baseId + "-" + key;
    row.setAttribute("aria-labelledby", label.id);
    return row;
  }

  const modes = group("mode", "Mode");
  const modeButtons = UI_MODES.map(mode => {
    const button = control(appendNode(modes, "button", "brand-darkmode-mode", MODE_LABELS[mode]));
    button.type = "button";
    setData(button, "mode", mode);
    button.addEventListener("click", () => update({ mode }));
    return button;
  });

  const surfaces = group("surface", "Surface tone");
  const swatches = Object.entries(presets || {}).map(([surface, colors]) => {
    const label = SURFACE_LABELS[surface] || titleCase(surface);
    const button = control(appendNode(surfaces, "button", "brand-darkmode-swatch", label));
    button.type = "button";
    setData(button, "surface", surface);
    setStyleProperty(button, "--swatch-bg", colors && colors.bgHex);
    setStyleProperty(button, "--swatch-fg", colors && colors.fgHex);
    button.addEventListener("click", () => update({ surface, bgHex: colors.bgHex, fgHex: colors.fgHex }));
    return button;
  });

  const colors = group("colors", "Custom colors");
  const colorInputs = [
    ["bgHex", "Background"],
    ["fgHex", "Text"],
  ].map(([key, labelText]) => {
    const label = appendNode(colors, "label", "brand-darkmode-color");
    appendNode(label, "span", "", labelText);
    const input = control(appendNode(label, "input"));
    input.type = "color";
    input.name = key;
    input.setAttribute("aria-label", labelText);
    const change = live => update({ surface: "custom", [key]: input.value }, live);
    input.addEventListener("input", () => change(true));
    input.addEventListener("change", () => change(false));
    return input;
  });

  const sliders = Object.entries(UI_SLIDERS).map(([key, meta]) => {
    const row = appendNode(root, "div", "brand-darkmode-slider");
    const label = appendNode(row, "label");
    appendNode(label, "span", "", meta.label);
    const input = control(appendNode(label, "input"));
    input.type = "range";
    input.name = key;
    input.min = String(meta.min);
    input.max = String(meta.max);
    input.step = "1";
    const output = appendNode(row, "span", "brand-darkmode-readout", "100%");
    output.setAttribute("aria-hidden", "true");
    const change = live => {
      const value = rangeValue(input);
      output.textContent = percentText(value);
      update({ [key]: value }, live);
    };
    input.addEventListener("input", () => change(true));
    input.addEventListener("change", () => change(false));
    return { input, output };
  });

  const skipLabel = appendNode(root, "label", "brand-darkmode-autoskip");
  const skip = control(appendNode(skipLabel, "input"));
  skip.type = "checkbox";
  skip.name = "autoSkipDark";
  appendNode(skipLabel, "span", "", "Auto-skip already-dark sites");
  skip.addEventListener("change", () => update({ autoSkipDark: skip.checked }));

  const render = (config = {}, options = {}) => {
    const disabled = Boolean(options.disabled);
    for (const button of modeButtons) {
      button.setAttribute("aria-pressed", String(config.mode === button.dataset.mode));
    }
    for (const button of swatches) {
      button.setAttribute("aria-pressed", String(config.surface === button.dataset.surface));
    }
    for (const input of colorInputs) {
      if (typeof config[input.name] === "string") {
        input.value = config[input.name];
      }
    }
    for (const { input, output } of sliders) {
      const raw = config[input.name];
      if (raw != null && raw !== "") {
        const value = Number(raw);
        if (Number.isFinite(value)) {
          input.value = String(value);
          output.textContent = percentText(value);
        }
      }
    }
    skip.checked = Boolean(config.autoSkipDark);
    for (const item of controls) {
      setDisabled(item, disabled);
    }
    return config;
  };

  render.elements = Object.freeze({
    modeButtons: Object.freeze(modeButtons.slice()),
    swatches: Object.freeze(swatches.slice()),
    colorInputs: Object.freeze(colorInputs.slice()),
    sliders: Object.freeze(sliders.slice()),
    autoSkipDark: skip,
  });

  return render;
}

export function createDebouncedSaver({
  delayMs = 200,
  onPreview,
  onSave,
  setTimer,
  clearTimer,
} = {}) {
  const preview = typeof onPreview === "function" ? onPreview : () => {};
  const save = typeof onSave === "function" ? onSave : () => {};
  const startTimer = typeof setTimer === "function"
    ? setTimer
    : (callback, delay) => globalThis.setTimeout(callback, delay);
  const stopTimer = typeof clearTimer === "function"
    ? clearTimer
    : timer => globalThis.clearTimeout(timer);
  let timer = null;
  let waiting = false;
  let latest;

  function cancelTimer() {
    if (timer !== null) {
      stopTimer(timer);
      timer = null;
    }
  }

  function commit() {
    cancelTimer();
    if (!waiting) {
      return undefined;
    }
    waiting = false;
    const value = latest;
    latest = undefined;
    return save(value);
  }

  function update(value, live) {
    latest = value;
    waiting = true;
    if (live === true) {
      preview(value);
      cancelTimer();
      timer = startTimer(() => {
        timer = null;
        commit();
      }, delayMs);
      return undefined;
    }
    return commit();
  }

  function flush() {
    return commit();
  }

  function cancel() {
    cancelTimer();
    waiting = false;
    latest = undefined;
  }

  Object.defineProperties(update, {
    flush: { value: flush },
    cancel: { value: cancel },
    pending: { get: () => waiting },
  });
  return update;
}

export function formatSiteStatus({ eligible, siteKey, config, autoSkipped, overflowFallback, source } = {}) {
  const isLocalFile = siteKey !== undefined && !siteKey;
  if (!eligible) {
    return { text: "Unsupported page", tone: "inactive" };
  }
  if (!config || config.mode === "off") {
    return {
      text: isLocalFile ? "Off (Global, local file)" : "Off",
      tone: "inactive",
    };
  }
  if (autoSkipped) {
    return { text: "Auto-skipped (already dark)", tone: "notice" };
  }
  if (overflowFallback) {
    return { text: "Active (Filter fallback)", tone: "warning" };
  }
  if (source === "site") {
    return { text: "Active (Site rule)", tone: "active" };
  }
  if (isLocalFile) {
    return { text: "Active (Global, local file)", tone: "active" };
  }
  return { text: "Active (Global)", tone: "active" };
}

function compareSiteKeys(left, right) {
  const lowerLeft = left.toLowerCase();
  const lowerRight = right.toLowerCase();
  if (lowerLeft !== lowerRight) {
    return lowerLeft < lowerRight ? -1 : 1;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

export function filterSiteRules(siteRules, query) {
  const needle = String(query == null ? "" : query).trim().toLowerCase();
  return Object.entries(siteRules || {})
    .filter(([siteKey]) => typeof siteKey === "string" && siteKey.toLowerCase().includes(needle))
    .sort(([left], [right]) => compareSiteKeys(left, right))
    .map(([siteKey, config]) => [siteKey, config]);
}

function orderedConfig(config) {
  const ordered = {};
  if (!config || typeof config !== "object") {
    return ordered;
  }
  for (const key of CONFIG_KEYS) {
    if (config[key] !== undefined) {
      ordered[key] = config[key];
    }
  }
  return ordered;
}

export function exportSettingsJson(state = {}) {
  const siteRules = {};
  const rules = state.siteRules && typeof state.siteRules === "object" ? state.siteRules : {};
  for (const siteKey of Object.keys(rules).sort(compareSiteKeys)) {
    siteRules[siteKey] = orderedConfig(rules[siteKey]);
  }
  return JSON.stringify({
    version: 1,
    globalDefault: orderedConfig(state.globalDefault),
    siteRules,
  }, null, 2);
}
