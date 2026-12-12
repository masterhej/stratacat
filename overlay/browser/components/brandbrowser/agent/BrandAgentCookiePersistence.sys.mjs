import {
  agentError,
  numberOrZero,
} from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";
import {
  assertNotSymlink,
  ensurePrivateDir0700,
  resolveConfinedPath,
  sharedSerializedPathWriter,
  writePrivateFileAtomic,
} from "resource:///modules/brandbrowser/agent/BrandAgentStorageIO.sys.mjs";
import {
  normalizeCookieRecord,
} from "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs";

const COOKIE_STORE_DIR = "agent-session-cookies";
const COOKIE_KEY_FILE = "agent-session-cookies.key";
const SESSION_RESTORE_TTL_MS = 24 * 3600 * 1000;

function cookieManagerFromOptions(options = {}) {
  return options.cookieManager ?? (typeof Services !== "undefined" ? Services?.cookies : null);
}

function sameSiteValue(value) {
  const constants = typeof Ci !== "undefined" ? Ci?.nsICookie ?? {} : {};
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2) {
    return value;
  }
  const text = String(value ?? "").toLowerCase();
  if (text === "strict" || text === "samesite_strict") {
    return constants.SAMESITE_STRICT ?? 2;
  }
  if (text === "none" || text === "samesite_none") {
    return constants.SAMESITE_NONE ?? 0;
  }
  return constants.SAMESITE_LAX ?? 1;
}

function schemeValue(cookie = {}) {
  const constants = typeof Ci !== "undefined" ? Ci?.nsICookie ?? {} : {};
  const rawScheme = cookie.schemeMap ?? cookie.scheme;
  if (typeof rawScheme === "number" && Number.isInteger(rawScheme)) {
    return rawScheme;
  }
  const text = String(rawScheme ?? "").toLowerCase();
  if (text === "https" || text === "scheme_https") {
    return constants.SCHEME_HTTPS ?? 2;
  }
  if (text === "http" || text === "scheme_http") {
    return constants.SCHEME_HTTP ?? 1;
  }
  if (text === "file" || text === "scheme_file") {
    return constants.SCHEME_FILE ?? 3;
  }
  return cookie.isSecure ? (constants.SCHEME_HTTPS ?? 2) : (constants.SCHEME_HTTP ?? 1);
}

function expirySecondsFromGecko(cookie) {
  if (cookie?.isSession) {
    return 0;
  }
  const raw = Number(cookie?.expiry ?? cookie?.expires ?? 0);
  if (!Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  return raw > 1e11 ? Math.floor(raw / 1000) : Math.floor(raw);
}

export function readCookiesForContext(userContextId, {
  cookieManager = null,
  sessionOnly = false,
  includeExpired = false,
  now = Date.now(),
} = {}) {
  const manager = cookieManager ?? cookieManagerFromOptions();
  const uci = numberOrZero(userContextId);
  if (!manager || typeof manager.getCookiesWithOriginAttributes !== "function" || !uci) {
    return [];
  }
  const attrs = JSON.stringify({ userContextId: uci });
  const cookies = [];
  for (const cookie of manager.getCookiesWithOriginAttributes(attrs) ?? []) {
    if (sessionOnly && !cookie.isSession) {
      continue;
    }
    const expiry = expirySecondsFromGecko(cookie);
    if (!includeExpired && !cookie.isSession && expiry && expiry * 1000 <= now) {
      continue;
    }
    cookies.push({
      host: String(cookie.host ?? ""),
      path: String(cookie.path ?? "/"),
      name: String(cookie.name ?? ""),
      value: String(cookie.value ?? ""),
      isSecure: Boolean(cookie.isSecure),
      isHttpOnly: Boolean(cookie.isHttpOnly),
      isSession: Boolean(cookie.isSession),
      expiry,
      expiryMs: expiry ? expiry * 1000 : 0,
      sameSite: sameSiteValue(cookie.sameSite),
      scheme: schemeValue(cookie),
      schemeMap: schemeValue(cookie),
      originAttributes: { ...(cookie.originAttributes ?? {}), userContextId: uci },
    });
  }
  return cookies;
}

export function writeCookiesForContext(userContextId, cookies = [], {
  cookieManager = null,
  overwrite = false,
  persistSessionCookies = false,
  now = Date.now(),
} = {}) {
  const manager = cookieManager ?? cookieManagerFromOptions();
  const uci = numberOrZero(userContextId);
  if (!manager || typeof manager.add !== "function" || !uci || !Array.isArray(cookies)) {
    return { imported: 0, skipped: 0, domains: [] };
  }
  const attrs = { userContextId: uci };
  const existingKeys = new Set();
  if (!overwrite && typeof manager.getCookiesWithOriginAttributes === "function") {
    for (const existing of manager.getCookiesWithOriginAttributes(JSON.stringify(attrs)) ?? []) {
      existingKeys.add(`${existing.host}\0${existing.path}\0${existing.name}`);
    }
  }
  let imported = 0;
  let skipped = 0;
  const domains = new Set();
  for (const raw of cookies) {
    const normalized = normalizeCookieRecord(raw, { persistSessionCookies, nowMs: now });
    if (!normalized) {
      skipped += 1;
      continue;
    }
    const key = `${normalized.host}\0${normalized.path}\0${normalized.name}`;
    if (!overwrite && existingKeys.has(key)) {
      skipped += 1;
      continue;
    }
    if (overwrite && typeof manager.remove === "function") {
      try {
        manager.remove(normalized.host, normalized.name, normalized.path, attrs);
      } catch {}
    }
    const expiryMs = normalized.isSession
      ? now + SESSION_RESTORE_TTL_MS
      : Math.max(1, Math.floor(Number(normalized.expiry) || 0)) * 1000;
    if (!normalized.isSession && expiryMs <= now) {
      skipped += 1;
      continue;
    }
    const preservedScheme = schemeValue({
      ...normalized,
      scheme: raw?.scheme,
      schemeMap: raw?.schemeMap,
    });
    manager.add(
      normalized.host,
      normalized.path,
      normalized.name,
      normalized.value,
      normalized.isSecure,
      normalized.isHttpOnly,
      normalized.isSession,
      expiryMs,
      attrs,
      sameSiteValue(normalized.sameSite),
      preservedScheme,
    );
    existingKeys.add(key);
    imported += 1;
    domains.add(normalized.host);
  }
  return { imported, skipped, domains: Array.from(domains).sort() };
}

export class BrandAgentCookiePersistence {
  constructor({
    catalog = null,
    writer = sharedSerializedPathWriter,
    profileDir = null,
    now = () => Date.now(),
    cryptoSource = null,
    cookieManager = null,
    isContextBlocked = null,
    reportError = null,
  } = {}) {
    this.catalog = catalog;
    this.writer = writer;
    this.profileDir = profileDir;
    this._now = now;
    this._crypto = cryptoSource ?? (typeof crypto !== "undefined" ? crypto : null);
    this._cookieManager = cookieManager;
    this._isContextBlocked = typeof isContextBlocked === "function" ? isContextBlocked : () => false;
    this._reportError = typeof reportError === "function" ? reportError : error => console.error?.(error);
    this._sessionCookieKey = null;
    this._sessionCookieKeyPromise = null;
    this._flushChains = new Map();
    this._restoringBrands = new Set();
    this._registeredWith = null;
    this._shutdownBlockerAdded = false;
    if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.generateQI === "function") {
      this.QueryInterface = ChromeUtils.generateQI(["nsIObserver"]);
    } else {
      this.QueryInterface = () => this;
    }
  }

  registerObservers(obsService = null) {
    const obs = obsService ?? (typeof Services !== "undefined" ? Services?.obs : null);
    if (obs && this._registeredWith !== obs) {
      obs.addObserver?.(this, "cookie-changed");
      obs.addObserver?.(this, "quit-application-granted");
      this._registeredWith = obs;
    }
    if (!this._shutdownBlockerAdded && typeof IOUtils?.profileBeforeChange?.addBlocker === "function") {
      try {
        IOUtils.profileBeforeChange.addBlocker(
          "BrandAgentCookiePersistence: flush session cookies",
          () => this.flushAllPersistedSessionCookies(),
        );
        this._shutdownBlockerAdded = true;
      } catch {}
    }
  }

  unregisterObservers() {
    const obs = this._registeredWith;
    if (!obs) {
      return;
    }
    for (const topic of ["cookie-changed", "quit-application-granted"]) {
      try {
        obs.removeObserver?.(this, topic);
      } catch {}
    }
    this._registeredWith = null;
  }

  _profileDir() {
    if (this.profileDir) {
      return this.profileDir;
    }
    if (typeof PathUtils !== "undefined" && PathUtils?.profileDir) {
      return PathUtils.profileDir;
    }
    throw agentError("internal_error", "A profile directory is unavailable");
  }

  _keyPath() {
    return PathUtils.join(this._profileDir(), COOKIE_KEY_FILE);
  }

  _storeDir() {
    return PathUtils.join(this._profileDir(), COOKIE_STORE_DIR);
  }

  async _getOrCreateSessionCookieKey() {
    if (this._sessionCookieKey) {
      return this._sessionCookieKey;
    }
    if (this._sessionCookieKeyPromise) {
      return this._sessionCookieKeyPromise;
    }
    if (!this._crypto?.subtle || typeof this._crypto.getRandomValues !== "function") {
      return null;
    }
    this._sessionCookieKeyPromise = (async () => {
      const keyPath = this._keyPath();
      assertNotSymlink(keyPath, "session cookie key");
      let rawKey = null;
      try {
        if (typeof IOUtils?.stat === "function" &&
            !(typeof Services !== "undefined" && Services?.appinfo?.OS === "WINNT")) {
          const st = await IOUtils.stat(keyPath);
          if ((Number(st?.permissions ?? 0) & 0o077) !== 0) {
            await IOUtils.setPermissions?.(keyPath, 0o600);
          }
        }
        const existing = await IOUtils.read(keyPath, { maxBytes: 64 });
        if (existing.byteLength === 32) {
          rawKey = existing instanceof Uint8Array ? existing : new Uint8Array(existing);
        }
      } catch {}
      if (!rawKey) {
        rawKey = new Uint8Array(32);
        this._crypto.getRandomValues(rawKey);
        await writePrivateFileAtomic(keyPath, rawKey, { mode: 0o600 });
      }
      const key = await this._crypto.subtle.importKey(
        "raw",
        rawKey,
        { name: "AES-GCM" },
        false,
        ["encrypt", "decrypt"],
      );
      this._sessionCookieKey = key;
      return key;
    })();
    try {
      return await this._sessionCookieKeyPromise;
    } finally {
      this._sessionCookieKeyPromise = null;
    }
  }

  _brands() {
    return this.catalog?.getCachedBrands?.() ?? [];
  }

  _brandByContextId(userContextId) {
    return this.catalog?.getCachedBrandByContextId?.(numberOrZero(userContextId)) ?? null;
  }

  onCookieChanged(subject) {
    if (typeof this.catalog?.hasPersistingSessionCookies === "function" &&
        !this.catalog.hasPersistingSessionCookies()) {
      return null;
    }
    try {
      const iface = typeof Ci !== "undefined" ? Ci?.nsICookieNotification : undefined;
      const notification = iface && typeof subject?.QueryInterface === "function"
        ? subject.QueryInterface(iface)
        : subject;
      const action = notification?.action;
      if (iface && action === iface.ALL_COOKIES_CLEARED) {
        const flush = this.flushAllPersistedSessionCookies();
        flush.catch(error => this._reportError(error));
        return flush;
      }
      if (iface && action === iface.COOKIES_BATCH_DELETED && notification?.batchDeletedCookies) {
        const affectedBrands = new Set();
        for (const item of notification.batchDeletedCookies.enumerate?.() ?? notification.batchDeletedCookies ?? []) {
          const c = typeof Ci !== "undefined" && Ci?.nsICookie && typeof item?.QueryInterface === "function"
            ? item.QueryInterface(Ci.nsICookie)
            : item;
          const uci = numberOrZero(c?.originAttributes?.userContextId);
          if (!uci) continue;
          const brand = this._brandByContextId(uci);
          if (brand?.persistSessionCookies && !this._restoringBrands.has(brand.uuid)) {
            affectedBrands.add(brand.uuid);
          }
        }
        if (!affectedBrands.size) {
          return null;
        }
        const flushes = Promise.all(Array.from(affectedBrands, uuid => this.flushBrandSessionCookies(uuid)));
        flushes.catch(error => this._reportError(error));
        return flushes;
      }
      const cookie = notification?.cookie ?? notification;
      const uci = numberOrZero(cookie?.originAttributes?.userContextId);
      if (!uci || !cookie?.isSession) {
        return null;
      }
      const brand = this._brandByContextId(uci);
      if (!brand?.persistSessionCookies || this._restoringBrands.has(brand.uuid)) {
        return null;
      }
      const flush = this.flushBrandSessionCookies(brand.uuid);
      flush.catch(error => this._reportError(error));
      return flush;
    } catch {
      return null;
    }
  }

  observe(subject, topic) {
    if (topic === "cookie-changed") {
      return this.onCookieChanged(subject);
    }
    if (topic === "quit-application-granted") {
      const flush = this.flushAllPersistedSessionCookies();
      flush.catch(() => {});
      return flush;
    }
    return null;
  }

  flushBrandSessionCookies(brandUuid) {
    const key = String(brandUuid ?? "");
    const previous = this._flushChains.get(key) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this._flushBrandSessionCookiesNow(key));
    const tail = run.finally(() => {
      if (this._flushChains.get(key) === tail) {
        this._flushChains.delete(key);
      }
    });
    tail.catch(() => {});
    this._flushChains.set(key, tail);
    return run;
  }

  async flushAllPersistedSessionCookies() {
    let count = 0;
    for (const brand of this._brands()) {
      if (brand?.persistSessionCookies) {
        count += await this.flushBrandSessionCookies(brand.uuid).catch(() => 0);
      }
    }
    while (this._flushChains.size) {
      await Promise.allSettled(Array.from(this._flushChains.values()));
    }
    await this.writer?.flush?.();
    return count;
  }

  async _flushBrandSessionCookiesNow(brandUuid) {
    const brand = this.catalog?.getCachedBrand?.(brandUuid);
    if (!brand?.persistSessionCookies) {
      return 0;
    }
    const manager = this._cookieManager ?? cookieManagerFromOptions();
    if (typeof manager?.getCookiesWithOriginAttributes !== "function") {
      return 0;
    }
    const key = await this._getOrCreateSessionCookieKey();
    if (!key) {
      return 0;
    }
    const cookies = readCookiesForContext(brand.userContextId, {
      cookieManager: manager,
      sessionOnly: true,
      now: this._now(),
    }).map(cookie => ({
      host: cookie.host,
      path: cookie.path,
      name: cookie.name,
      value: cookie.value,
      isSecure: cookie.isSecure,
      isHttpOnly: cookie.isHttpOnly,
      isSession: true,
      sameSite: cookie.sameSite,
      scheme: cookie.scheme,
    }));
    const storeDir = this._storeDir();
    await ensurePrivateDir0700(storeDir);
    const iv = new Uint8Array(12);
    this._crypto.getRandomValues(iv);
    const plaintext = new TextEncoder().encode(JSON.stringify({ schema_version: 1, cookies }));
    const ciphertext = new Uint8Array(await this._crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext));
    const envelope = new Uint8Array(12 + ciphertext.byteLength);
    envelope.set(iv, 0);
    envelope.set(ciphertext, 12);
    const destination = resolveConfinedPath(storeDir, `${brand.uuid}.enc`);
    await this.writer.write(destination, envelope, { mode: 0o600 });
    return cookies.length;
  }

  async restoreAllPersistedSessionCookies() {
    if (typeof IOUtils?.read !== "function") {
      return 0;
    }
    const brands = this._brands().filter(brand => brand?.persistSessionCookies);
    if (!brands.length) {
      return 0;
    }
    const key = await this._getOrCreateSessionCookieKey();
    if (!key) {
      return 0;
    }
    let restored = 0;
    for (const brand of brands) {
      if (this._isContextBlocked(brand.userContextId)) {
        continue;
      }
      this._restoringBrands.add(brand.uuid);
      try {
        const source = resolveConfinedPath(this._storeDir(), `${brand.uuid}.enc`);
        assertNotSymlink(source, "session cookie store");
        const envelope = await IOUtils.read(source, { maxBytes: 10 * 1024 * 1024 });
        if (envelope.byteLength <= 12) {
          continue;
        }
        const bytes = envelope instanceof Uint8Array ? envelope : new Uint8Array(envelope);
        const iv = bytes.subarray(0, 12);
        const ciphertext = bytes.subarray(12);
        const plaintext = await this._crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
        const parsed = JSON.parse(new TextDecoder("utf-8").decode(plaintext));
        const result = writeCookiesForContext(brand.userContextId, parsed?.cookies ?? [], {
          cookieManager: this._cookieManager ?? cookieManagerFromOptions(),
          overwrite: true,
          now: this._now(),
        });
        restored += result.imported;
      } catch {} finally {
        this._restoringBrands.delete(brand.uuid);
      }
    }
    return restored;
  }

  async shutdown() {
    return this.flushAllPersistedSessionCookies();
  }
}
