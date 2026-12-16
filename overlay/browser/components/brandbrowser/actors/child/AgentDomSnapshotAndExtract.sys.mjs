// Snapshot, extraction, fetch, and selector/query operations for BrandAgent content actors.

import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  isOriginAllowed,
  parseFrameRef,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";
import { detectChallengeInDocument } from "resource:///modules/brandbrowser/core/BrandAgentChallenges.mjs";
import { CONSENT_VENDOR_RULES, isSuccessNotice } from "resource:///modules/brandbrowser/core/BrandAgentPageClassifier.mjs";
import { formatBlockAttribution } from "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs";
import {
  cleanExtractedMarkdown,
  formatCompactForms,
  formatRedactedMarker,
  sliceExtractText,
} from "resource:///modules/brandbrowser/core/BrandAgentSnapshot.mjs";
import {
  accessibleName,
  ariaCheckedState,
  ariaPressedState,
  clamp,
  classifyControlWidget,
  compactText,
  describeElement,
  describedByText,
  elementBox,
  explicitRole,
  fileInput,
  findDeepestTextMatches,
  hasInvalidMarker,
  hasVisibleBox,
  hidesSubtree,
  imagePreviewMeta,
  inferredRole,
  inputValue,
  isControlCandidate,
  isEditableElement,
  isEffectivelyDisabled,
  isElementVisible,
  isFieldInvalid,
  isInteractiveElement,
  isSensitiveField,
  labelsFor,
  numberOrZero,
  outboundValue,
  passiveValidationMessage,
  readableMarkdown,
  referencedElement,
  safeComputedStyle,
  safeMatches,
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

function parentOf(el) {
  return el.parentElement ?? el.getRootNode?.()?.host;
}

// Inert controls still render and must remain discoverable as disabled.
function rendered(el) {
  return isElementVisible(el, { includeInert: true });
}

const SKIP_SUBTREES = new Set(["head", "script", "style", "noscript", "template", "svg"]);

// Iterate lazily so neither a huge sibling list nor a large select consumes the budget.
function* elements(root, limit = Infinity) {
  const stack = [[root][Symbol.iterator]()];
  while (stack.length && limit > 0) {
    const { value: el, done } = stack.at(-1).next();
    if (done) {
      stack.pop();
      continue;
    }
    if (el?.nodeType !== 1) continue;
    limit--;
    if (SKIP_SUBTREES.has(el.localName)) continue;
    yield el;
    if (el.localName === "select") continue;
    if (el.children?.length) stack.push(el.children[Symbol.iterator]());
    if (el.shadowRoot?.mode === "open" && el.shadowRoot.children?.length) {
      stack.push(el.shadowRoot.children[Symbol.iterator]());
    }
  }
}

function rememberSecret(el, secrets) {
  if (secrets.overflow || !isSensitiveField(el)) return;
  storeSecret(inputValue(el), secrets);
}

function storeSecret(value, secrets) {
  if (value.length >= 4 && !secrets.has(value)) {
    if (secrets.size >= 128 || value.length > 8192) {
      secrets.overflow = true;
      return;
    }
    secrets.add(value);
    const normalized = value.replace(/\s+/gu, " ").trim();
    if (normalized.length >= 4) secrets.add(normalized);
  }
}

// Include fields outside a scoped read. Keep values in the child, including
// during actions that clear or remove a password field before showing an error.
function collectSecrets(root, secrets = new Set()) {
  let fields;
  try {
    fields = root?.querySelectorAll?.("input,textarea,[contenteditable]");
  } catch {}
  let remaining = 512;
  for (const el of fields ?? elements(root?.documentElement ?? root)) {
    if (secrets.overflow) break;
    if (!isSensitiveField(el)) continue;
    if (--remaining < 0) {
      secrets.overflow = true;
      break;
    }
    storeSecret(inputValue(el), secrets);
  }
  return secrets;
}

// Only page-authored strings can contain echoed values. Protocol enums, refs,
// redaction markers and compact syntax must survive even a fail-closed scrub.
const CONTENT_KEYS = new Set([
  "title", "url", "name", "label", "labels", "text", "value", "alt", "href", "id", "test_id",
  "ariaLabel", "validation_message", "described_by", "hint", "placeholder", "message", "files",
  "pattern", "accept", "min", "max", "minlength", "maxlength", "step", "autocomplete", "controls",
  "headings", "textSample", "iframeSrcs", "messages", "errors", "notices", "cookie_names",
  "markdown", "caption", "rows", "context",
]);

function scrub(result, secrets) {
  if (!secrets.size && !secrets.overflow) return result;
  const values = [...secrets].sort((a, b) => b.length - a.length);
  const visit = (obj, parentKey, structured = false) => {
    for (const [key, value] of Object.entries(obj)) {
      const field = Array.isArray(obj) ? parentKey : key;
      if (typeof value === "string") {
        if (!structured && !CONTENT_KEYS.has(field)) continue;
        if (secrets.overflow) {
          if (value) obj[key] = "[redacted]";
          continue;
        }
        let text = value;
        for (const secret of values) {
          if (text.includes(secret)) text = text.replaceAll(secret, "[redacted]");
        }
        if (text !== value) obj[key] = text;
      } else if (value && typeof value === "object" && !Object.isFrozen(value)) {
        visit(value, field, structured || field === "structured");
      }
    }
  };
  visit(result);
  return result;
}

function optionsFor(el, limit) {
  const options = [];
  const count = Math.min(limit, el.options?.length ?? 0);
  for (let i = 0; i < count; i++) {
    const option = el.options[i];
    options.push({
      value: String(option.value ?? ""),
      label: String(option.label ?? option.text ?? ""),
      selected: !!option.selected,
      disabled: isEffectivelyDisabled(option),
    });
  }
  return options;
}

function required(el) {
  return !!el.required || el.getAttribute("aria-required") === "true";
}

function controlState(el, target) {
  if (isEffectivelyDisabled(el)) target.disabled = true;
  if (required(el)) target.required = true;
  if (el.readOnly || el.getAttribute("aria-readonly") === "true") target.readonly = true;
  if (isFieldInvalid(el)) {
    target.invalid = true;
    target.validation_message = passiveValidationMessage(el);
  }
  const hint = describedByText(el);
  if (hint) target.described_by = hint;
  const checked = ariaCheckedState(el);
  const pressed = ariaPressedState(el);
  if (checked !== undefined) target.checked = checked;
  if (pressed !== undefined) target.pressed = pressed;
  for (const attr of ["haspopup", "controls", "busy", "expanded", "selected"]) {
    const value = el.getAttribute("aria-" + attr);
    if (value != null) {
      target[attr] = attr === "controls" || attr === "haspopup" ? value : value === "true";
    }
  }
  for (const attr of ["placeholder", "accept", "pattern", "min", "max", "minlength", "maxlength", "step", "autocomplete"]) {
    const value = el.getAttribute(attr);
    if (value) target[attr] = value;
  }
  if (el.multiple) target.multiple = true;
  if (el.localName === "select") target.options_count = el.options?.length ?? 0;
}

function discoverControls(root, secrets, { limit = Infinity, deadline = Infinity, keepNodes = true } = {}) {
  const hidden = [];
  const candidates = [];
  const byControl = new Map();
  const byTrigger = new Map();
  const counts = new Map();
  const nodes = [];
  let visited = 0;
  for (const el of elements(root, limit)) {
    if (visited && visited % 32 === 0 && deadline !== Infinity && Date.now() >= deadline) break;
    visited++;
    if (keepNodes) nodes.push(el);
    if (el.shadowRoot?.mode === "open") collectSecrets(el.shadowRoot, secrets);
    if (el.getRootNode?.()?.host) rememberSecret(el, secrets);
    if (el.localName === "label" || el.hasAttribute("aria-controls")) candidates.push(el);
    if (!fileInput(el) && el.localName !== "select") continue;
    let ancestor = parentOf(el);
    const key = fileInput(el) ? "upload" : "native";
    for (let level = 0; ancestor && level < 4; level++, ancestor = parentOf(ancestor)) {
      const count = counts.get(ancestor) ?? { upload: 0, native: 0 };
      count[key]++;
      counts.set(ancestor, count);
    }
    if (hidden.length < 64 && !rendered(el)) hidden.push(el);
  }

  for (const el of hidden) {
    if (deadline !== Infinity && Date.now() >= deadline) break;
    const key = fileInput(el) ? "upload" : "native";
    const sameRoot = node => node.getRootNode?.() === el.getRootNode?.();
    const visible = node => sameRoot(node) && rendered(node);
    let trigger = Array.prototype.slice.call(el.labels ?? [], 0, 64).find(visible) ??
      candidates.find(node => node.localName === "label" &&
        (node.control === el || (el.id && node.getAttribute("for") === el.id)) && visible(node));
    if (!trigger && el.id) {
      trigger = candidates.find(node => node.getAttribute("aria-controls")?.split(/\s+/u).includes(el.id) && visible(node));
    }
    let fallback;
    let ancestor = parentOf(el);
    for (let level = 0; !trigger && ancestor && level < 4; level++, ancestor = parentOf(ancestor)) {
      if (["html", "body", "form"].includes(ancestor.localName)) {
        if (key === "native" && counts.get(ancestor)?.native === 1) {
          const widgets = Array.prototype.slice.call(ancestor.children ?? [], 0, 64).filter(child =>
            ["combobox", "listbox"].includes(explicitRole(child)) && rendered(child));
          if (widgets.length === 1) fallback ??= widgets[0];
        }
        break;
      }
      if (counts.get(ancestor)?.[key] !== 1 || !rendered(ancestor)) continue;
      if (isControlCandidate(ancestor) || ancestor.localName === "label" ||
          /dropzone|upload/iu.test(ancestor.className) || ancestor.hasAttribute("data-dropzone")) {
        trigger = ancestor;
        break;
      }
      if (!fallback) {
        const widget = Array.prototype.slice.call(ancestor.children ?? [], 0, 64).find(child =>
          child !== el && (child.localName === "button" ||
            ["button", "combobox", "listbox"].includes(explicitRole(child))) && rendered(child));
        fallback = widget ?? ancestor;
      }
    }
    trigger ??= fallback;
    if (trigger && !byTrigger.get(trigger)?.[key]) {
      byControl.set(el, trigger);
      byTrigger.set(trigger, { ...byTrigger.get(trigger), [key]: el });
    }
  }
  return { nodes, hidden, byTrigger, byControl };
}

function addLinks(target, links, mint) {
  if (links?.upload) target.upload = mint(links.upload);
  if (links?.native) target.native = mint(links.native);
}

// Match complete class tokens on containers. A modal-open page or an
// open-modal button can otherwise contribute unrelated controls to opened.
function popupClass(el, pattern) {
  return pattern.test(el.className) && !["html", "body", "main"].includes(el.localName) &&
    !isControlCandidate(el);
}

function isDialog(el) {
  return (el.localName === "dialog" && (el.open || el.hasAttribute("open"))) ||
    ["dialog", "alertdialog"].includes(explicitRole(el)) ||
    el.getAttribute("aria-modal") === "true" ||
    popupClass(el, /(?:^|\s)modal(?:\s|$)/iu);
}

function positionedOverlay(style) {
  return ["fixed", "sticky"].includes(style?.position) &&
    /^\d+$/u.test(String(style.zIndex).trim()) && Number.isFinite(Number(style.zIndex));
}

function overlayRoot(hit) {
  for (let el = hit; el; el = parentOf(el)) {
    if (isDialog(el) || positionedOverlay(safeComputedStyle(el))) return el;
  }
  return hit;
}

function blockerFor(el, mint, rule) {
  const blocker = {
    ref: mint(el),
    kind: rule ? "cookie_banner" : isDialog(el) ? "dialog" : "overlay",
    name: accessibleName(el) || compactText(safeVisibleText(el, 120, { maxNodes: 80 })),
  };
  if (rule) blocker.vendor = rule.id;
  for (const child of elements(el, 160)) {
    if (child === el) continue;
    const matches = key => rule?.[key].some(selector => safeMatches(child, selector));
    const close = matches("close");
    const reject = matches("reject");
    const accept = matches("accept");
    if (!(close || reject || accept || isControlCandidate(child)) || !rendered(child)) continue;
    const name = accessibleName(child) || (child.type === "submit" ? child.value : "");
    if (close || /^(?:close|dismiss|cancel|x)\b|^×$/iu.test(name)) {
      blocker.dismiss_ref ??= mint(child);
    } else if (reject || /^(?:reject|decline|deny|refuse|only necessary|necessary only)\b/iu.test(name)) {
      blocker.reject_ref ??= mint(child);
    } else if (accept || /^(?:accept|agree|allow|i agree|okay|ok)\b/iu.test(name)) {
      blocker.accept_ref ??= mint(child);
    }
  }
  return blocker;
}

function occlusionPass(win, mint) {
  const blockers = new Map();
  const width = win.innerWidth;
  const height = win.innerHeight;
  const known = width > 0 && height > 0;
  let hits = 0;
  const add = (el, rule) => {
    if (!blockers.has(el) || rule) blockers.set(el, blockerFor(el, mint, rule));
    return blockers.get(el);
  };
  const check = (el, node, box = elementBox(el)) => {
    const left = box.left ?? box.x;
    const top = box.top ?? box.y;
    if (known && (left >= width || top >= height || left + box.width <= 0 || top + box.height <= 0)) {
      node.offscreen = true;
      return;
    }
    if (hits >= 128 || !box.width || !box.height) return;
    const x = left + box.width / 2;
    const y = top + box.height / 2;
    if (known && (x < 0 || y < 0 || x >= width || y >= height)) return;
    hits++;
    const hit = win.document.elementFromPoint?.(x, y);
    if (!hit || hit === el || nearest(hit, ancestor => ancestor === el)) return;
    const overlay = overlayRoot(hit);
    // Node.contains does not cross an open shadow boundary.
    if (overlay === el || nearest(el, ancestor => ancestor === hit || ancestor === overlay)) return;
    node.cov = add(overlay).ref;
  };
  return { add, check, blockers };
}

function isFormField(el) {
  if (el.localName === "input") return el.type !== "hidden";
  if (["textarea", "select", "button"].includes(el.localName)) return true;
  if (el.isContentEditable && !parentOf(el)?.isContentEditable) return true;
  return ["textbox", "combobox", "listbox", "checkbox", "radio", "switch", "slider", "spinbutton"].includes(explicitRole(el));
}

function nearest(el, matches) {
  for (let parent = parentOf(el); parent; parent = parentOf(parent)) {
    if (matches(parent)) return parent;
  }
  return null;
}

function formOwner(el) {
  if (el.hasAttribute("form")) return el.form ?? null;
  return el.form ?? nearest(el, node => node.localName === "form");
}

function isSubmit(el) {
  return el.localName === "button" && (el.getAttribute("type") ?? "submit").toLowerCase() === "submit" ||
    el.localName === "input" && ["submit", "image"].includes(el.type?.toLowerCase());
}

function formInfo(form, mint) {
  return form
    ? { ref: mint(form), name: accessibleName(form) || form.getAttribute("name") || form.id || "" }
    : { name: "Unowned" };
}

function addSubmit(group, el, mint) {
  if (!group.submit_ref && isSubmit(el)) {
    group.submit_ref = mint(el);
    group.submit_disabled = isEffectivelyDisabled(el);
  }
}

function extractForms(root, mint, secrets, occlusion, compact) {
  const links = discoverControls(root, secrets);
  const groups = new Map();
  const radios = new Map();
  for (const el of links.nodes) {
    if (!isFormField(el)) continue;
    const via = links.byControl.get(el);
    if (!via && !rendered(el)) continue;
    const form = formOwner(el);
    if (!groups.has(form)) {
      groups.set(form, { ...formInfo(form, mint), fields: [] });
      radios.set(form, new Map());
    }
    const group = groups.get(form);
    addSubmit(group, el, mint);
    const role = inferredRole(el);
    const sensitive = sensitiveKindFor(el);
    const field = {
      ref: mint(el), tag: el.localName, role, label: accessibleName(el),
      type: String(el.type ?? role), name: el.getAttribute("name") ?? "",
      widget: classifyControlWidget(el),
      value: sensitive || fileInput(el) ? "" : el.isContentEditable || "value" in el
        ? inputValue(el) : el.getAttribute("aria-valuetext") ?? el.getAttribute("aria-valuenow") ?? "",
    };
    if (sensitive) {
      field.value_redacted = true;
      field.redacted_marker = formatRedactedMarker(sensitive, inputValue(el));
    }
    controlState(el, field);
    if (field.described_by) {
      field.hint = field.described_by;
      delete field.described_by;
    }
    if (el.localName === "select") field.options = optionsFor(el, 30);
    if (fileInput(el)) field.files = Array.from(el.files ?? [], file => String(file.name ?? "")).filter(Boolean);
    if (via) field.via = mint(via);
    addLinks(field, links.byTrigger.get(el), mint);
    occlusion.check(via ?? el, field);
    if (role === "radio") {
      const container = nearest(el, node => explicitRole(node) === "radiogroup");
      const key = container ?? field.name;
      if (key) {
        const map = radios.get(form);
        if (!map.has(key)) {
          const radio = {
            ...field, role: "radiogroup", type: "radio", value: "", options: [], options_count: 0,
            label: container ? accessibleName(container) : field.name,
          };
          if (container) radio.ref = mint(container);
          delete radio.checked;
          map.set(key, radio);
          group.fields.push(radio);
        }
        const radio = map.get(key);
        radio.options.push(field);
        radio.options_count++;
        if (field.checked) radio.value = field.value;
        if (field.required) radio.required = true;
        if (!field.disabled) delete radio.disabled;
        if (field.invalid) {
          radio.invalid = true;
          radio.validation_message = field.validation_message;
        }
        continue;
      }
    }
    group.fields.push(field);
  }
  // Legacy unowned JSON fields are flat. Compact output always has form headers.
  if (!compact && groups.size === 1 && groups.has(null)) return groups.get(null).fields;
  return [...groups.values()];
}

const VENDORS = CONSENT_VENDOR_RULES.filter(rule => rule.id !== "generic");
const VENDOR_SELECTOR = VENDORS.flatMap(rule => rule.detect).join(",");
const GENERIC_CONSENT = CONSENT_VENDOR_RULES.find(rule => rule.id === "generic");
const GENERIC_SELECTOR = GENERIC_CONSENT.detect.join(",");
const DIALOG_SELECTOR = "dialog,[role='dialog'],[role='alertdialog'],[aria-modal='true'],.modal";
const ARIA_LIVE_SELECTOR = "[role='alert'],[role='status'],[aria-live]";
const HEURISTIC_MESSAGE_SELECTOR = ".toast,.error,.success,.notice,.notification,.alert";

// Portals can be appended well beyond the walk limit. Cap the number of
// results inspected per category independently of the ordinary DOM walk.
function* probe(root, selector, limit) {
  let matches;
  try {
    matches = root.querySelectorAll?.(selector);
  } catch {
    return;
  }
  const inspect = Math.min(matches?.length ?? 0, Math.max(limit * 8, 512));
  let yielded = 0;
  for (let i = 0; i < inspect && yielded < limit; i++) {
    const el = matches[i];
    if (el?.nodeType !== 1 || SKIP_SUBTREES.has(el.localName) ||
        nearest(el, ancestor => SKIP_SUBTREES.has(ancestor.localName))) continue;
    yielded++;
    yield el;
  }
}

function consentRule(el) {
  return VENDORS.find(rule => rule.detect.some(selector => safeMatches(el, selector)));
}

function genericConsentCandidate(el, overlay) {
  if (["html", "body", "main"].includes(el.localName) || /^(?:app|root|__next)$/iu.test(el.id) ||
      isControlCandidate(el)) return false;
  if (overlay || /cookie|consent|banner/iu.test(el.id + " " + el.className) || safeMatches(el, GENERIC_SELECTOR)) {
    return true;
  }
  // An unlabelled leaf banner may have copy and direct choices. A page
  // wrapper containing unrelated controls and a nested banner is not one.
  if (!el.children?.length || el.children.length > 12) return false;
  let choice = false;
  for (const child of el.children) {
    if (child.localName === "button" || explicitRole(child) === "button") choice = true;
    else if (!["p", "span", "strong", "a", "h1", "h2", "h3"].includes(child.localName)) return false;
  }
  return choice;
}

function isGenericConsent(el) {
  if (safeMatches(el, GENERIC_SELECTOR)) return true;
  const text = safeVisibleText(el, 600, { maxNodes: 80 });
  return /\bcookies?\b/iu.test(text) && /\b(?:agree|accept|allow|decline|reject|consent|manage)\b/iu.test(text);
}

const MARKER_SELECTORS = {
  hcaptcha: ".h-captcha,[data-hcaptcha-widget-id],textarea[name='h-captcha-response']",
  turnstile: ".cf-turnstile,input[name='cf-turnstile-response'],[data-turnstile-callback]",
  arkose: "#arkose,#funcaptcha,[data-arkose],[data-funcaptcha],#arkose-captcha,#arkose_captcha,[class*='arkose'],[class*='funcaptcha']",
  geetest: "[data-geetest],[class*='geetest_']",
  awsWaf: "#aws-waf-token,input[name='aws-waf-token'],[data-aws-waf],[class*='aws-waf']",
  altcha: "altcha-widget",
  datadome: "#datadome,[data-datadome],[class*='datadome']",
  perimeterx: "#px-captcha,[data-px-captcha]",
  friendlyCaptcha: ".frc-captcha,[data-frc-captcha]",
  cfInterstitial: "#challenge-running,#cf-challenge-running,.cf-browser-verification,#cf-wrapper",
  recaptchaPassive: ".grecaptcha-badge,[data-size='invisible'][data-sitekey]",
  recaptcha: ".g-recaptcha,[data-sitekey][class*='recaptcha']",
};
const MARKER_SELECTOR = Object.values(MARKER_SELECTORS).join(",");
const OTP_SELECTOR = "input[autocomplete~='one-time-code' i],input[name*='otp' i],input[id*='otp' i]," +
  "input[name*='mfa' i],input[name*='2fa' i],input[aria-label*='verification code' i]";

function* observeElements(root, nodes, deadline) {
  const priority = new Set();
  for (const [selector, limit] of [
    [MARKER_SELECTOR, 64], ["iframe", 32], [OTP_SELECTOR, 8],
    [DIALOG_SELECTOR, 32], [ARIA_LIVE_SELECTOR, 32], [HEURISTIC_MESSAGE_SELECTOR, 32], [GENERIC_SELECTOR, 16],
  ]) {
    for (const el of probe(root, selector, limit)) priority.add(el);
  }
  yield* priority;
  for (let i = 0; i < nodes.length; i++) {
    if (i && i % 32 === 0 && Date.now() >= deadline) break;
    if (!priority.has(nodes[i])) yield nodes[i];
  }
}

function challengeSignals(el, signals) {
  if (el.localName === "iframe" && signals.iframeSrcs.length < 32) {
    const src = el.src || el.getAttribute("src");
    if (src) signals.iframeSrcs.push(src.slice(0, 2048));
  }
  if (el.localName === "input" && el.type !== "hidden" && signals.otpInputs.length < 8 &&
      (sensitiveKindFor(el) === "otp" || /verification code/iu.test(el.getAttribute("aria-label") ?? ""))) {
    signals.otpInputs.push({
      autocomplete: el.getAttribute("autocomplete") ?? "", name: el.name ?? "",
      id: el.id ?? "", ariaLabel: el.getAttribute("aria-label") ?? "",
    });
  }
  if (!safeMatches(el, MARKER_SELECTOR)) return;
  for (const [key, selector] of Object.entries(MARKER_SELECTORS)) {
    if (!safeMatches(el, selector)) continue;
    if (key === "recaptcha" && (el.getAttribute("data-size") === "invisible" ||
        el.getAttribute("data-badge") === "invisible" || !rendered(el))) {
      signals.markers.recaptchaPassive = true;
    } else {
      signals.markers[key] = true;
    }
  }
}

function coversViewport(el, win) {
  const { innerWidth: w, innerHeight: h } = win;
  if (!(w > 0 && h > 0)) return false;
  const box = elementBox(el);
  const x = box.left ?? box.x;
  const y = box.top ?? box.y;
  const area = Math.max(0, Math.min(w, x + box.width) - Math.max(0, x)) *
    Math.max(0, Math.min(h, y + box.height) - Math.max(0, y));
  return area >= w * h * 0.4;
}

function actionRowContext(el, ownName) {
  const stopTags = new Set(["html", "body", "main", "form", "ul", "ol", "table", "tbody", "thead", "tfoot"]);
  const itemTags = new Set(["li", "tr", "article", "section", "fieldset", "dd"]);
  const itemRoles = new Set(["row", "listitem", "article", "region", "group", "option", "menuitem"]);
  const clean = raw => {
    let text = compactText(raw, 240);
    if (ownName && text.includes(ownName)) {
      text = text.split(ownName).join(" ");
    }
    text = text.replace(/\s+/gu, " ").replace(/^[\s|·•—–\-:;,]+|[\s|·•—–\-:;,]+$/gu, "").trim();
    return compactText(text, 72);
  };
  let fallback = "";
  let ancestor = parentOf(el);
  for (let depth = 0; ancestor && depth < 6; depth++, ancestor = parentOf(ancestor)) {
    const tag = ancestor.localName?.toLowerCase() ?? "";
    if (stopTags.has(tag)) break;
    const role = explicitRole(ancestor);
    const isItem = itemTags.has(tag) || itemRoles.has(role);
    const rawText = safeVisibleText(ancestor, 280, { maxNodes: 80 });
    const ctx = clean(rawText);
    if (isItem && ctx) {
      return ctx;
    }
    if (!fallback && ctx && rawText.length <= 300) {
      fallback = ctx;
    }
  }
  return fallback;
}

function sanitizedLinkPath(el) {
  const raw = String(el?.href || el?.getAttribute?.("href") || "").trim();
  if (!raw || raw.startsWith("#") || /^javascript:/iu.test(raw)) return "";
  try {
    const u = new URL(raw, el?.ownerDocument?.URL || "http://localhost");
    if (u.protocol === "http:" || u.protocol === "https:") {
      return u.pathname.slice(0, 80);
    }
  } catch {}
  return "";
}

function disambiguateDuplicateActions(actions, actionElements) {
  const counts = new Map();
  for (const action of actions) {
    const key = `${action.role}\0${action.name}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const dupGroups = new Map();
  for (let i = 0; i < actions.length; i++) {
    const action = actions[i];
    const key = `${action.role}\0${action.name}`;
    if ((counts.get(key) ?? 0) <= 1) continue;
    const el = actionElements[i];
    const ctx = actionRowContext(el, action.name);
    if (ctx) {
      action.context = ctx;
    }
    if (!dupGroups.has(key)) dupGroups.set(key, []);
    dupGroups.get(key).push({ action, el });
  }
  for (const group of dupGroups.values()) {
    const seenCtx = new Map();
    for (const item of group) {
      const c = item.action.context ?? "";
      seenCtx.set(c, (seenCtx.get(c) ?? 0) + 1);
    }
    let ordinal = 1;
    for (const { action, el } of group) {
      const c = action.context ?? "";
      if ((seenCtx.get(c) ?? 0) > 1) {
        const pathHint = sanitizedLinkPath(el);
        if (pathHint) {
          action.context = c ? compactText(`${c} (${pathHint})`, 80) : pathHint;
        } else {
          action.context = c ? `${c} #${ordinal}` : `#${ordinal}`;
        }
      }
      ordinal++;
    }
  }
}

function actionInfo(el, mint, linked = false) {
  const flags = [];
  if (isEffectivelyDisabled(el)) flags.push("disabled");
  if (required(el)) flags.push("required");
  if (el.readOnly || el.getAttribute("aria-readonly") === "true") flags.push("readonly");
  if (isFieldInvalid(el)) flags.push("invalid");
  const checked = ariaCheckedState(el);
  if (checked !== undefined) flags.push(checked === "mixed" ? "mixed" : checked ? "checked" : "unchecked");
  if (ariaPressedState(el)) flags.push("pressed");
  if (el.getAttribute("aria-expanded") === "true") flags.push("expanded");
  const name = accessibleName(el) || (linked || el.localName === "label" ? messageText(el) : "");
  return { ref: mint(el), role: inferredRole(el), name, flags };
}

function messageKind(el) {
  const role = explicitRole(el);
  const live = role === "alert" || role === "status" || ["assertive", "polite"].includes(el.getAttribute("aria-live"));
  const tokens = el.id + " " + el.className;
  const errToken = /(?:^|[\s_-])(?:err|error|danger|invalid)(?:[\s_-]|$)/iu.test(tokens);
  const okToken = /(?:^|[\s_-])(?:ok|toast|success|notice|notification|alert)(?:[\s_-]|$)/iu.test(tokens);
  if (!live && !errToken && !okToken) return null;
  if (!live && (["html", "body", "main", "button", "a", "input", "select", "textarea", "label", "form"].includes(el.localName) ||
      isControlCandidate(el))) {
    return null;
  }
  if (["button", "a", "input", "select", "textarea", "label", "form"].includes(el.localName) ||
      isControlCandidate(el)) {
    return role === "alert" ? "errors" : "notices";
  }
  if (errToken || role === "alert" && !/success|notice/iu.test(tokens)) return "errors";
  return "notices";
}

function messageText(el) {
  return compactText(safeVisibleText(el, 320, { maxNodes: 80 }), 240);
}

function updateFormSummary(forms, el, mint) {
  const form = el.localName === "form" ? el : formOwner(el);
  if (!form) return;
  if (!forms.has(form)) {
    if (forms.size >= 32) return;
    forms.set(form, {
      ...formInfo(form, mint), fields_count: 0, required_count: 0, filled_count: 0, invalid_count: 0,
    });
  }
  if (el === form) return;
  const summary = forms.get(form);
  addSubmit(summary, el, mint);
  if (el.localName === "button" || ["submit", "image", "button", "reset"].includes(el.type?.toLowerCase())) return;
  summary.fields_count++;
  if (required(el)) summary.required_count++;
  if (isFieldInvalid(el)) summary.invalid_count++;
  const checked = ariaCheckedState(el);
  const filled = checked ?? (fileInput(el) ? el.files?.length : el.value || el.getAttribute("aria-valuenow") ||
    (el.isContentEditable && el.textContent?.trim()));
  if (filled) summary.filled_count++;
}

const EFFECT_ATTRIBUTES = ["aria-invalid", "aria-expanded", "hidden", "disabled", "aria-disabled", "open", "class", "style"];

function popupRoot(el) {
  return isDialog(el) || ["menu", "listbox"].includes(explicitRole(el)) ||
    el.hasAttribute("popover") || popupClass(el, /(?:^|\s)(?:popover|menu)(?:\s|$)/iu);
}

function noteInvalid(state, el) {
  if (state.invalid.size >= 32 || !el) return;
  rememberSecret(el, state.secrets);
  state.invalid.set(el, { name: accessibleName(el), message: passiveValidationMessage(el) });
}

function noteEffect(state, el, added, attr) {
  if (el?.nodeType !== 1 || state.roots.size >= 32) return;
  if (added && (el.localName === "input" || el.localName === "textarea" || el.isContentEditable)) {
    rememberSecret(el, state.secrets);
  }
  // Untouched required fields can already fail native constraints. The
  // capture listener handles actual validation attempts on those fields.
  const invalid = (added || attr === "aria-invalid" || attr === "class") && isFormField(el) && hasInvalidMarker(el);
  const message = messageKind(el);
  const popup = (added || ["hidden", "open", "class", "style", "aria-expanded"].includes(attr)) && popupRoot(el);
  if (!invalid && !message && !popup) return;
  state.roots.add(el);
  if (invalid) noteInvalid(state, el);
  if (popup) state.popups.add(el);
  if (message) state.messages.set(el, message);
}

// Retain only salient elements. Defer visibility, live text and ref resolution
// to the polling read, since an action may deliver many batches of mutations.
function recordEffects(state, records) {
  if (!records.length) return;
  state.lastMutationAt = Date.now();
  const count = Math.min(records.length, 5000 - state.count);
  state.count += count;
  let budget = 512;
  for (let i = 0; i < count && state.roots.size < 32; i++) {
    const { target, addedNodes, attributeName } = records[i];
    noteEffect(state, target, false, attributeName);
    if (!attributeName && target?.nodeType === 1 && !state.messages.has(target)) {
      let parent = parentOf(target);
      for (let depth = 0; parent && depth < 4 && state.roots.size < 32; depth++, parent = parentOf(parent)) {
        const kind = messageKind(parent);
        if (kind) {
          state.roots.add(parent);
          state.messages.set(parent, kind);
          break;
        }
      }
    }
    if (attributeName === "aria-expanded" && target?.getAttribute("aria-expanded") === "true") {
      const ids = target.getAttribute("aria-controls")?.trim();
      if (ids) {
        for (const id of ids.split(/\s+/u, 32)) {
          if (state.roots.size >= 32) break;
          noteEffect(state, referencedElement(target, id), true);
        }
      }
    }
    for (const added of addedNodes ?? []) {
      if (budget <= 0 || state.roots.size >= 32) break;
      if (added.nodeType !== 1 || SKIP_SUBTREES.has(added.localName)) {
        budget--;
        continue;
      }
      for (const el of elements(added, Math.min(80, budget))) {
        budget--;
        noteEffect(state, el, true);
        if (state.roots.size >= 32) break;
      }
    }
  }
}

function effectSecrets(doc, secrets) {
  collectSecrets(doc, secrets);
  for (const el of elements(doc.documentElement, 1024)) {
    if (el.getRootNode?.()?.host) rememberSecret(el, secrets);
  }
  return secrets;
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

  armEffects({ frameIndex = 0, expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    this.disarmEffects();
    this.ensureRefState(leaseEpoch);
    try {
      const win = this.win;
      const doc = win?.document;
      if (!doc?.documentElement) return { outcome: "navigated" };
      const state = {
        doc, frameIndex, expectedSnapshotGen, leaseEpoch: leaseEpoch || this._leaseEpoch,
        roots: new Set(), popups: new Set(), messages: new Map(), invalid: new Map(),
        count: 0, lastMutationAt: Date.now(), secrets: new Set(),
        pushScheduled: false,
      };
      this._effects = state;
      effectSecrets(doc, state.secrets);
      const notifyParent = () => {
        if (state.pushScheduled || this._effects !== state) return;
        state.pushScheduled = true;
        Promise.resolve().then(() => {
          state.pushScheduled = false;
          if (this._effects !== state) return;
          try {
            this.actor?.sendAsyncMessage?.("BrandAgent:EffectsChanged", {
              lastMutationAt: state.lastMutationAt,
              count: state.count,
            });
          } catch {}
        });
      };
      state.onInvalid = event => {
        noteInvalid(state, event.target);
        notifyParent();
      };
      const Observer = win.MutationObserver ?? globalThis.MutationObserver;
      state.observer = new Observer(records => {
        recordEffects(state, records);
        if (records?.length) notifyParent();
      });
      state.observer.observe(doc.documentElement, {
        childList: true, subtree: true, attributes: true, attributeFilter: EFFECT_ATTRIBUTES,
      });
      doc.addEventListener("invalid", state.onInvalid, true);
    } catch (error) {
      return this._effectsFailure(error);
    }
    return { outcome: "done", push: true };
  }

  collectEffects({
    frameIndex = this._effects?.frameIndex ?? 0,
    expectedSnapshotGen = this._effects?.expectedSnapshotGen ?? 0,
    leaseEpoch = this._effects?.leaseEpoch ?? 0,
  } = {}) {
    const state = this._effects;
    if (!state) return { outcome: "done", armed: false };
    try {
      const navigated = state.doc !== this.win?.document;
      if (navigated || state.leaseEpoch !== (leaseEpoch || this._leaseEpoch) || state.leaseEpoch !== this._leaseEpoch) {
        this.disarmEffects();
        return { outcome: navigated ? "navigated" : "lease_revoked" };
      }
      const mint = el => this._mintOnDemandRef(el, frameIndex, expectedSnapshotGen, 1, leaseEpoch);
      return this._readEffects(state, mint);
    } catch (error) {
      return this._effectsFailure(error);
    }
  }

  _effectsFailure(error) {
    this.disarmEffects();
    if (/dead object/iu.test(String(error))) return { outcome: "navigated" };
    throw error;
  }

  _readEffects(state, mint) {
    recordEffects(state, state.observer.takeRecords?.() ?? []);
    const result = {
      outcome: "done", armed: true, mutation_count: state.count, lastMutationAt: state.lastMutationAt,
      dom_changed: state.count > 0, invalid: [], errors: [], notices: [], opened: [], dialog_opened: false,
    };
    if (state.count >= 5000) result.dom_churn = "high";
    for (const [el, invalid] of state.invalid) {
      if (!el.isConnected) continue;
      result.invalid.push({ ref: mint(el), name: invalid.name, message: passiveValidationMessage(el) || invalid.message });
    }
    for (const [el, kind] of state.messages) {
      if (!el.isConnected || !rendered(el)) continue;
      const text = messageText(el);
      const category = isSuccessNotice(text) ? "notices" : kind;
      if (text && !result[category].includes(text)) result[category].push(text);
    }
    const seen = new Set();
    for (const root of state.popups) {
      if (!root.isConnected || !rendered(root)) continue;
      if (isDialog(root)) result.dialog_opened = true;
      if (result.opened.length >= 15) continue;
      for (const el of elements(root, 160)) {
        if (result.opened.length >= 15) break;
        if (el !== root && el.isConnected && !seen.has(el) && isControlCandidate(el) && rendered(el)) {
          seen.add(el);
          result.opened.push(actionInfo(el, mint));
        }
      }
    }
    return scrub(result, effectSecrets(state.doc, state.secrets));
  }

  disarmEffects() {
    const state = this._effects;
    this._effects = null;
    if (state) {
      // Navigation can invalidate either Gecko wrapper independently.
      try { state.observer?.disconnect(); } catch {}
      try {
        if (state.onInvalid) state.doc.removeEventListener("invalid", state.onInvalid, true);
      } catch {}
      state.secrets.clear();
    }
    return { outcome: "done" };
  }

  armWaitWatch({ watchId = "", leaseEpoch = 0 } = {}) {
    this.disarmWaitWatch(watchId);
    this.ensureRefState(leaseEpoch);
    try {
      const win = this.win;
      const doc = win?.document;
      if (!doc?.documentElement) return { outcome: "navigated" };
      const key = String(watchId || "default");
      this._waitWatches ??= new Map();
      const Observer = win.MutationObserver ?? globalThis.MutationObserver;
      let scheduled = false;
      const push = () => {
        if (scheduled || !this._waitWatches?.has(key)) return;
        scheduled = true;
        Promise.resolve().then(() => {
          scheduled = false;
          if (!this._waitWatches?.has(key)) return;
          try {
            this.actor?.sendAsyncMessage?.("BrandAgent:WaitChanged", { watchId: key });
          } catch {}
        });
      };
      const observer = new Observer(records => {
        if (records?.length) push();
      });
      observer.observe(doc.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
      this._waitWatches.set(key, { observer, doc });
      return { outcome: "done", armed: true };
    } catch {
      return { outcome: "done", armed: false };
    }
  }

  disarmWaitWatch(watchId = null) {
    if (!this._waitWatches) return { outcome: "done" };
    if (watchId == null) {
      for (const entry of this._waitWatches.values()) {
        try { entry.observer?.disconnect(); } catch {}
      }
      this._waitWatches.clear();
      return { outcome: "done" };
    }
    const key = String(watchId || "default");
    const entry = this._waitWatches.get(key);
    if (entry) {
      this._waitWatches.delete(key);
      try { entry.observer?.disconnect(); } catch {}
    }
    return { outcome: "done" };
  }

  collectNavigationEffects({ frameIndex = 0, expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    const start = Date.now();
    const deadline = start + 60;
    this.ensureRefState(leaseEpoch);
    const win = this.win;
    const doc = win?.document;
    const root = doc?.body ?? doc?.documentElement;
    if (!root) return { outcome: "navigated" };
    const mint = el => this._mintOnDemandRef(el, frameIndex, expectedSnapshotGen, 1, leaseEpoch);
    const secrets = collectSecrets(doc);
    const result = {
      outcome: "done",
      url: doc.location?.href ?? "",
      title: doc.title ?? "",
      ready_state: doc.readyState ?? "",
      headings: [],
      textSample: safeVisibleText(root, 1500, { maxNodes: 384 }).slice(0, 1500),
      iframeSrcs: [],
      markers: {},
      otpInputs: [],
      forms: [],
      invalid: [],
      errors: [],
      notices: [],
    };
    const seenInvalid = new Set();
    let visited = 0;
    for (const el of elements(root, 1024)) {
      if (visited && visited % 32 === 0 && Date.now() >= deadline) break;
      visited++;
      challengeSignals(el, result);
      const tag = el.localName;
      if (tag === "form" && result.forms.length < 16 && rendered(el)) {
        result.forms.push({ ref: mint(el) });
      }
      if (result.headings.length < 5 && /^h[123]$/u.test(tag) && rendered(el)) {
        const headingText = messageText(el);
        if (headingText) result.headings.push(headingText);
      }
      if (result.invalid.length < 32 && isFormField(el) && hasInvalidMarker(el) && !seenInvalid.has(el) && rendered(el)) {
        seenInvalid.add(el);
        result.invalid.push({
          ref: mint(el),
          name: accessibleName(el),
          message: passiveValidationMessage(el),
        });
      }
      const kind = messageKind(el);
      if (kind && rendered(el)) {
        const text = messageText(el);
        if (text) {
          const category = isSuccessNotice(text) ? "notices" : kind;
          if (result[category].length < 15 && !result[category].includes(text)) {
            result[category].push(text);
          }
        }
      }
    }
    return scrub(result, secrets);
  }

  collectObserveSignals({
    scope_ref, max_actions = 25, include_images = true, frameIndex = parseFrameRef(scope_ref)?.frameIndex ?? 0, expectedSnapshotGen = 0, leaseEpoch = 0,
  } = {}) {
    const start = Date.now();
    const deadline = start + 100;
    this.ensureRefState(leaseEpoch);
    const win = this.win;
    const doc = win?.document;
    const root = scope_ref
      ? this.lookupRef(scope_ref, { expectedSnapshotGen, leaseEpoch }).element
      : doc?.body ?? doc?.documentElement;
    if (!root) return { outcome: scope_ref ? "stale_ref" : "navigated" };
    const mint = el => this._mintOnDemandRef(el, frameIndex, expectedSnapshotGen, 1, leaseEpoch);
    const occlusion = occlusionPass(win, mint);
    const maxActions = clamp(numberOrZero(max_actions), 1, 100);
    const forms = new Map();
    const secrets = collectSecrets(doc);
    const links = discoverControls(root, secrets, { limit: 1024, deadline: start + 40 });
    const signals = {
      outcome: "done", title: doc.title, url: doc.location?.href ?? "", ready_state: doc.readyState,
      headings: [], textSample: safeVisibleText(root, 2000, { maxNodes: 512 }).slice(0, 2000),
      iframeSrcs: [], markers: {}, otpInputs: [], actions: [], messages: [], errors: [],
    };
    if (include_images) signals.images = [];
    const searchRoot = scope_ref ? root : doc;
    for (const el of probe(searchRoot, VENDOR_SELECTOR, 64)) {
      if (!rendered(el)) continue;
      const rule = consentRule(el);
      if (rule) {
        signals.consent = occlusion.add(el, rule);
        break;
      }
    }
    let generic = null;
    const actionElements = [];
    for (const el of observeElements(searchRoot, links.nodes, deadline)) {
      challengeSignals(el, signals);
      const tag = el.localName;
      const overlay = isDialog(el) || positionedOverlay(safeComputedStyle(el));
      const vendor = !signals.consent && safeMatches(el, VENDOR_SELECTOR);
      const candidate = !signals.consent && !generic && genericConsentCandidate(el, overlay);
      const message = signals.messages.length < 10 && messageKind(el);
      const heading = signals.headings.length < 5 && /^h[123]$/u.test(tag);
      const image = tag === "img" && signals.images?.length < 10;
      const field = isFormField(el);
      const linked = links.byTrigger.get(el);
      const control = linked || isControlCandidate(el);
      if (!overlay && !vendor && !candidate && !message && !heading && !image && !field && !control && tag !== "form") continue;
      const visible = rendered(el);
      if ((visible || links.byControl.has(el)) && (field || tag === "form")) updateFormSummary(forms, el, mint);
      if (!visible) continue;
      if (heading) signals.headings.push(messageText(el));
      const rule = vendor && consentRule(el);
      if (rule) signals.consent = occlusion.add(el, rule);
      if (candidate && !rule && isGenericConsent(el)) generic = el;
      if (overlay && occlusion.blockers.size < 32 && coversViewport(el, win)) occlusion.add(el);
      if (message) {
        const text = messageText(el);
        if (text && !signals.messages.includes(text)) {
          signals.messages.push(text);
          if (message === "errors" && !isSuccessNotice(text)) signals.errors.push(text);
        }
      }
      if (image && !["none", "presentation"].includes(explicitRole(el)) && el.getAttribute("alt") !== "") {
        signals.images.push({ ref: mint(el), ...imagePreviewMeta(el) });
      }
      if (control && tag !== "option" && signals.actions.length < maxActions) {
        const action = actionInfo(el, mint, !!linked);
        addLinks(action, linked, mint);
        occlusion.check(el, action);
        signals.actions.push(action);
        actionElements.push(el);
      }
    }
    disambiguateDuplicateActions(signals.actions, actionElements);
    if (!signals.consent && generic) signals.consent = occlusion.add(generic, GENERIC_CONSENT);
    signals.forms = [...forms.values()];
    signals.blockers = [...occlusion.blockers.values()];
    signals.modal = signals.blockers.find(blocker => blocker.kind === "dialog") ?? null;
    return scrub(signals, secrets);
  }

  extractPage({
    scope_ref,
    frameIndex = parseFrameRef(scope_ref)?.frameIndex ?? 0,
    format = "json",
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
    const secrets = collectSecrets(doc);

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
          // A single large form should still yield the first complete fields.
          if (Array.isArray(entry.fields)) {
            const partial = { ...entry, fields: [] };
            used += JSON.stringify(partial).length + (kept.length ? 1 : 0);
            for (const field of entry.fields) {
              used += JSON.stringify(field).length + (partial.fields.length ? 1 : 0);
              if (used > limit) break;
              partial.fields.push(field);
            }
            if (partial.fields.length) kept.push(partial);
          }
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
        const rawMd = readableMarkdown(root, this.refStore.liveRefsByElement(expectedSnapshotGen), MAX_CAPTURE_CEILING);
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

      if (kind === "forms") {
        const mint = el => this._mintOnDemandRef(el, frameIndex, expectedSnapshotGen, 1, leaseEpoch);
        const groups = extractForms(root, mint, secrets, occlusionPass(this.win, mint), format === "compact");
        const budgeted = entriesWithinBudget(scrub(groups, secrets), limit);
        if (format === "compact") {
          result.forms_compact = formatCompactForms(budgeted);
          if (modes.length === 1) {
            totalChars = result.forms_compact.length;
          }
        } else {
          result.forms = budgeted;
        }
        continue;
      }
      const selector = { links: "a[href]", tables: "table" }[kind];
      const fullEntries = [];
      const matches = doc.createTreeWalker(root, this.win.NodeFilter.SHOW_ELEMENT);
      for (let el = root; el; el = matches.nextNode()) {
        if (!safeMatches(el, selector) || !isElementVisible(el)) {
          continue;
        }
        if (kind === "links") {
          fullEntries.push({ text: safeVisibleText(el, 4096) || accessibleName(el), href: String(el.href ?? "") });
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
    return scrub(result, secrets);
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
    if (scopeRef && (!root || !rendered(root))) {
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
    const secrets = collectSecrets(document);
    // Allow some headroom for pruned subtrees without walking the entire
    // document for a small or generation-zero annotation snapshot.
    const links = discoverControls(root, secrets, { limit: Math.min(10000, maxNodes * 4), keepNodes: false });
    const bindings = new WeakMap();
    state.binding = element => {
      if (bindings.has(element)) return bindings.get(element);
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
      const binding = { ref, elementIndex };
      bindings.set(element, binding);
      return binding;
    };
    state.mint = el => state.binding(el).ref;
    state.links = links.byTrigger;
    state.occlusion = occlusionPass(win, state.mint);
    const hiddenControls = links.hidden.filter(el => fileInput(el) && !links.byControl.has(el)).map(el => ({
      ref: state.mint(el), tag: "input", input_type: "file", name: accessibleName(el),
      accept: el.getAttribute("accept") ?? "", multiple: !!el.multiple,
    }));
    const serializeChildren = (node, depth) => {
      const children = [];
      if (!node || state.nodes >= state.maxNodes) {
        state.truncated ||= state.nodes >= state.maxNodes;
        return children;
      }
      const pushNodes = (list) => {
        for (const child of list ?? []) {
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
    return scrub({
      ...this.snapshotMetadata(),
      blockers: [...state.occlusion.blockers.values()],
      hidden_controls: hiddenControls,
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
    }, secrets);
  }

  _serializeElement(element, depth, context) {
    const { frameIndex, interactiveOnly, state, serializeChildren } = context;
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
    if (hidesSubtree(element, style, { includeInert: true })) {
      return null;
    }
    const children = serializeChildren(element, depth + 1);
    const box = elementBox(element);
    if (!hasVisibleBox(style, box)) {
      return children.length ? { role: "group", name: "", children, depth } : null;
    }
    const role = inferredRole(element);
    const interactive = isInteractiveElement(element);
    const links = state.links.get(element);
    const control = isControlCandidate(element) || !!links;
    const isFrame = tag === "iframe" || tag === "frame";
    const sensitiveKind = sensitiveKindFor(element);
    const text = sensitiveKind
      ? ""
      : compactText(
          !element.childElementCount || interactive || links || explicitRole(element) || ["button", "a", "summary", "option", "label"].includes(tag)
            ? safeVisibleText(element, 8192)
            : "",
        );
    const meaningful =
      control || text || role !== "generic" ||
      explicitRole(element) ||
      ["form", "img", "input", "select", "textarea", "iframe", "frame", "details", "label"].includes(tag) ||
      children.length > 0;
    if (!meaningful && element !== state.scopeElement) {
      return children.length
        ? { role: "group", name: "", children, depth }
        : null;
    }
    if (interactiveOnly && element !== state.scopeElement && !control && !isEditableElement(element) && !isFrame) {
      return children.length
        ? { role: "group", name: "", children, depth }
        : null;
    }

    const { ref, elementIndex } = state.binding(element);
    const type = tag == "input" ? (element.getAttribute("type") ?? "text").toLowerCase() : "";
    const node = {
      ref,
      frame_index: frameIndex,
      element_index: elementIndex,
      tag,
      role,
      name: accessibleName(element) || (links ? text : ""),
      labels: labelsFor(element).map(label => compactText(label)),
      text,
      depth,
      interactive,
      editable: isEditableElement(element),
      hidden: false,
      box,
      children,
    };
    if (control) {
      node.control = true;
      addLinks(node, links, state.mint);
      state.occlusion.check(element, node, box);
    }
    controlState(element, node);
    if (tag === "select") node.options_preview = optionsFor(element, 6);
    if (tag === "img") Object.assign(node, imagePreviewMeta(element));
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
    if (tag === "details") node.expanded ??= !!element.open;
    if (tag === "option") node.selected ??= !!element.selected;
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
    let hostSrc = "";
    try {
      hostSrc = String(found.src || found.getAttribute?.("src") || "");
    } catch {}
    const hasSrcdoc = Boolean(found.hasAttribute?.("srcdoc"));
    return {
      outcome: "ready",
      hostRef,
      hostSrc,
      hasSrcdoc,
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
    this.disarmEffects();
    this.disarmWaitWatch();
    this.abortAllFetches();
  }
}
