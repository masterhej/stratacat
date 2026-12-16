/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  agentError,
  numberOrZero,
} from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";

const lazy = {};
if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.defineESModuleGetters === "function") {
  ChromeUtils.defineESModuleGetters(lazy, {
    PasswordGenerator: "resource://gre/modules/shared/PasswordGenerator.sys.mjs",
  });
}

const LOCAL_DEV_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const PW_UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const PW_LOWER = "abcdefghijkmnopqrstuvwxyz";
const PW_DIGITS = "23456789";
const PW_SYMBOLS = "!@#$%^&*-_+=";
const PW_ALL = PW_UPPER + PW_LOWER + PW_DIGITS + PW_SYMBOLS;

function isAllowedCredentialOrigin(origin) {
  try {
    const parsed = new URL(String(origin || ""));
    if (parsed.protocol === "https:") {
      return true;
    }
    if (parsed.protocol === "http:" && LOCAL_DEV_HOSTS.has(parsed.hostname.toLowerCase())) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function defaultGenerateStrongPassword(length = 20) {
  const len = Math.min(64, Math.max(12, Math.floor(Number(length) || 20)));
  if (typeof lazy.PasswordGenerator?.generatePassword === "function" && len <= 24) {
    try {
      const generated = lazy.PasswordGenerator.generatePassword({ inputMaxLength: len });
      if (typeof generated === "string" && generated.length === len) {
        return generated;
      }
    } catch {}
  }
  const bytes = new Uint8Array(len + 16);
  crypto.getRandomValues(bytes);
  const chars = [
    PW_UPPER[bytes[0] % PW_UPPER.length],
    PW_LOWER[bytes[1] % PW_LOWER.length],
    PW_DIGITS[bytes[2] % PW_DIGITS.length],
    PW_SYMBOLS[bytes[3] % PW_SYMBOLS.length],
  ];
  for (let i = 4; i < len; i++) {
    chars.push(PW_ALL[bytes[i] % PW_ALL.length]);
  }
  // Fisher-Yates shuffle using remaining CSPRNG bytes.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = bytes[(i + 4) % bytes.length] % (i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join("");
}

function isVaultLockedError(err) {
  if (!err) return false;
  if (err.agentCode === "vault_locked") return true;
  if (typeof Cr !== "undefined" && (err.result === Cr.NS_ERROR_NOT_AVAILABLE || err.result === Cr.NS_ERROR_ABORT)) {
    return true;
  }
  return /primary password|token is locked|NS_ERROR_NOT_AVAILABLE/iu.test(String(err.message ?? err));
}

function isDuplicateLoginError(err) {
  return /already exists/iu.test(String(err?.message ?? err));
}

export class BrandCredentialService {
  constructor({
    registry,
    policyEnforcer,
    leaseController,
    catalog,
    tabResolver,
    actorResolver,
    attachAfterPayload = null,
    loginsService = null,
    tokenResolver = null,
    loginInfoFactory = null,
    passwordGenerator = null,
  } = {}) {
    this.registry = registry;
    this.policyEnforcer = policyEnforcer;
    this.leaseController = leaseController;
    this.catalog = catalog;
    this._tabResolver = tabResolver;
    this._actorResolver = actorResolver;
    this._attachAfterPayload = attachAfterPayload;
    this._loginsOverride = loginsService;
    this._tokenResolver = tokenResolver;
    this._loginInfoFactory = loginInfoFactory;
    this._passwordGenerator = passwordGenerator;
    this._sessionHandles = new WeakMap();
    this._generatedRequests = new Map();
    this._observerRegistered = false;
  }

  QueryInterface = typeof ChromeUtils !== "undefined" && typeof ChromeUtils.generateQI === "function"
    ? ChromeUtils.generateQI(["nsIObserver"])
    : function() { return this; };

  registerObservers() {
    if (this._observerRegistered || typeof Services === "undefined" || !Services?.obs?.addObserver) {
      return;
    }
    this._observerRegistered = true;
    try {
      Services.obs.addObserver(this, "passwordmgr-crypto-login");
      Services.obs.addObserver(this, "passwordmgr-crypto-loginCanceled");
    } catch {}
  }

  unregisterObservers() {
    if (!this._observerRegistered || typeof Services === "undefined" || !Services?.obs?.removeObserver) {
      return;
    }
    this._observerRegistered = false;
    try { Services.obs.removeObserver(this, "passwordmgr-crypto-login"); } catch {}
    try { Services.obs.removeObserver(this, "passwordmgr-crypto-loginCanceled"); } catch {}
  }

  observe(_subject, topic) {
    if (topic !== "passwordmgr-crypto-login") {
      return;
    }
    for (const session of this.registry?.sessions?.values?.() ?? []) {
      if (this.registry.isSessionLive(session)) {
        session.events?.push?.({
          type: "vault_unlocked",
          brand_uuid: session.brandUuid,
          ts: Date.now(),
        });
      }
    }
  }

  shutdown() {
    this.unregisterObservers();
    this._generatedRequests.clear();
  }

  _logins() {
    return this._loginsOverride ?? (typeof Services !== "undefined" ? Services.logins : null);
  }

  _getToken() {
    if (typeof this._tokenResolver === "function") {
      return this._tokenResolver();
    }
    if (typeof Cc !== "undefined" && typeof Ci !== "undefined" && Ci.nsIPKCS11Token) {
      return Cc["@mozilla.org/security/internalkeytoken;1"].createInstance(Ci.nsIPKCS11Token);
    }
    return null;
  }

  _createLoginInfo({ origin, formActionOrigin, username, password, brandUuid }) {
    if (typeof this._loginInfoFactory === "function") {
      return this._loginInfoFactory({ origin, formActionOrigin, username, password, brandUuid });
    }
    const login = Cc["@mozilla.org/login-manager/loginInfo;1"].createInstance(Ci.nsILoginInfo);
    login.init(origin, formActionOrigin ?? "", null, username ?? "", password, "", "");
    login.QueryInterface(Ci.nsILoginMetaInfo).stratacatBrandUuid = brandUuid;
    return login;
  }

  vaultStatus() {
    try {
      const token = this._getToken();
      if (!token) {
        return { vault: "unavailable", has_primary_password: false, unlocked: false };
      }
      const hasPrimary = Boolean(token.hasPassword);
      if (!hasPrimary) {
        return { vault: "no_primary_password", has_primary_password: false, unlocked: true };
      }
      const unlocked = Boolean(token.isLoggedIn);
      return {
        vault: unlocked ? "unlocked" : "locked",
        has_primary_password: true,
        unlocked,
      };
    } catch {
      return { vault: "unavailable", has_primary_password: false, unlocked: false };
    }
  }

  _brandForSession(session) {
    return this.catalog?.getCachedBrand?.(session?.brandUuid) ?? null;
  }

  _requireProfilePasswordsEnabled(session) {
    const brand = this._brandForSession(session);
    if (brand?.allowProfilePasswords !== true) {
      throw agentError(
        "profile_passwords_disabled",
        `Profile ${session?.brandName || session?.brandUuid} has allow_profile_passwords disabled (enable via management brand.update or Brand Editor)`,
        { rpcCode: -32001 },
      );
    }
    return brand;
  }

  _handleStore(session) {
    let store = this._sessionHandles.get(session);
    if (!store) {
      store = { byHandle: new Map(), byGuid: new Map(), nextId: 1 };
      this._sessionHandles.set(session, store);
    }
    return store;
  }

  _handleForGuid(session, guid) {
    const store = this._handleStore(session);
    const key = String(guid || "");
    let handle = store.byGuid.get(key);
    if (!handle) {
      handle = `c${store.nextId++}`;
      store.byGuid.set(key, handle);
      store.byHandle.set(handle, key);
    }
    return handle;
  }

  _guidForHandle(session, handle) {
    const store = this._handleStore(session);
    return store.byHandle.get(String(handle || "")) ?? null;
  }

  _verifiedTabOrigin(session, record) {
    const wg = record?.browser?.browsingContext?.currentWindowGlobal;
    const principal = wg?.documentPrincipal;
    let origin = "";
    if (principal) {
      if (principal.isNullPrincipal) {
        throw agentError("secret_origin_mismatch", "Credential operations require a non-opaque HTTPS document principal");
      }
      origin = String(principal.originNoSuffix || "");
    } else if (record?.url) {
      try {
        origin = new URL(String(record.url)).origin;
      } catch {
        origin = "";
      }
    }
    if (!isAllowedCredentialOrigin(origin)) {
      throw agentError(
        "secret_origin_mismatch",
        `Profile credentials require an https:// origin (or localhost for local development); got "${origin || "unknown"}"`,
      );
    }
    if (typeof this.policyEnforcer?.mayLoadDocument === "function") {
      const check = this.policyEnforcer.mayLoadDocument(session, `${origin}/`);
      if (check && check.allowed === false) {
        throw agentError(
          "origin_not_allowed",
          check.reason || `Origin ${origin} is not permitted by brand navigate_allow policy`,
        );
      }
    }
    return origin;
  }

  _vaultLockedError(vs = null) {
    return agentError(
      "vault_locked",
      "Firefox Primary Password is locked. Request a human handoff with reason='primary_password' so the user can unlock Firefox.",
      {
        retryable: true,
        reason: "primary_password",
        vault: vs?.vault ?? "locked",
      },
    );
  }

  async credentialStatus(session) {
    const brand = this._brandForSession(session);
    return {
      allow_profile_passwords: brand?.allowProfilePasswords === true,
      ...this.vaultStatus(),
    };
  }

  async credentialList(session, { tab_id } = {}) {
    this._requireProfilePasswordsEnabled(session);
    const record = this._tabResolver(session, tab_id);
    this.leaseController.assertReadable(session, record, "dom");
    const origin = this._verifiedTabOrigin(session, record);
    const logins = this._logins();
    if (!logins) {
      throw agentError("storage_unavailable", "Firefox LoginManager is unavailable");
    }

    const vs = this.vaultStatus();
    if (!vs.unlocked) {
      const metadata = typeof logins.searchLoginsMetadata === "function"
        ? await logins.searchLoginsMetadata({ stratacatBrandUuid: session.brandUuid, origin })
        : [];
      return {
        origin,
        vault: vs.vault,
        count: metadata.length,
        credentials: [],
      };
    }

    let matches;
    try {
      matches = await logins.searchLoginsAsync({
        stratacatBrandUuid: session.brandUuid,
        origin,
        nonInteractive: true,
      });
    } catch (ex) {
      if (isVaultLockedError(ex)) {
        const metadata = typeof logins.searchLoginsMetadata === "function"
          ? await logins.searchLoginsMetadata({ stratacatBrandUuid: session.brandUuid, origin })
          : [];
        return {
          origin,
          vault: "locked",
          count: metadata.length,
          credentials: [],
        };
      }
      throw ex;
    }

    const credentials = matches.map(login => {
      const guid = login.QueryInterface?.(Ci.nsILoginMetaInfo)?.guid ?? login.guid;
      return {
        cred: this._handleForGuid(session, guid),
        username: String(login.username ?? ""),
      };
    });
    return {
      origin,
      vault: vs.vault,
      count: credentials.length,
      credentials,
    };
  }

  async _inspectTarget(session, record, ref, { requirePassword = false } = {}) {
    const actor = await this._actorResolver(record);
    if (!actor || typeof actor.inspectSecretTarget !== "function") {
      throw agentError("actor_unavailable", "Target tab actor is unavailable for credential fill");
    }
    const inspected = await actor.inspectSecretTarget({
      ref,
      expectedSnapshotGen: numberOrZero(record.snapshotGen),
      leaseEpoch: numberOrZero(record.leaseEpoch ?? session.leaseEpoch),
    });
    if (!inspected || inspected.outcome !== "ready") {
      const code = inspected?.outcome === "stale_ref"
        ? "stale_ref"
        : inspected?.outcome === "secret_origin_mismatch"
          ? "secret_origin_mismatch"
          : "secret_target_invalid";
      throw agentError(code, inspected?.detail || `Credential target ${ref} is not ready`);
    }
    if (requirePassword && !inspected.has_been_type_password && inspected.input_type !== "password" && !inspected.is_sensitive) {
      throw agentError("secret_target_invalid", `Target ref ${ref} must be a password input`);
    }
    return { actor, inspected };
  }

  async fillCredential(session, params = {}) {
    return this.credentialFill(session, params);
  }

  async credentialFill(session, {
    tab_id,
    cred = "",
    username_ref = "",
    password_ref = "",
    submit = false,
    after = "none",
    after_max_bytes = 2048,
  } = {}) {
    this._requireProfilePasswordsEnabled(session);
    const record = this._tabResolver(session, tab_id);
    this.leaseController.assertMutable(session, record);
    const origin = this._verifiedTabOrigin(session, record);
    const logins = this._logins();
    if (!logins) {
      throw agentError("storage_unavailable", "Firefox LoginManager is unavailable");
    }

    const vs = this.vaultStatus();
    if (!vs.unlocked) {
      throw this._vaultLockedError(vs);
    }

    const { actor, inspected } = await this._inspectTarget(session, record, password_ref, {
      requirePassword: true,
    });
    if (inspected.origin !== origin) {
      throw agentError("secret_origin_mismatch", "Password field frame origin does not match verified tab origin");
    }
    const innerWindowId = numberOrZero(inspected.inner_window_id);
    const formActionOrigin = inspected.form_action_origin || origin;

    let usernameInspected = null;
    if (username_ref) {
      const u = await this._inspectTarget(session, record, username_ref, { requirePassword: false });
      if (u.inspected.origin !== origin || numberOrZero(u.inspected.inner_window_id) !== innerWindowId) {
        throw agentError("secret_origin_mismatch", "Username field must belong to the same verified document as password field");
      }
      usernameInspected = u.inspected;
    }

    // Re-check vault lock synchronously right before non-interactive decrypt.
    const vsNow = this.vaultStatus();
    if (!vsNow.unlocked) {
      throw this._vaultLockedError(vsNow);
    }

    let matchedLogin = null;
    let resolvedHandle = cred ? String(cred) : "";
    try {
      if (resolvedHandle) {
        const guid = this._guidForHandle(session, resolvedHandle);
        if (!guid) {
          throw agentError("credential_not_found", `Unknown credential handle "${resolvedHandle}" for this session`);
        }
        const found = await logins.searchLoginsAsync({
          guid,
          stratacatBrandUuid: session.brandUuid,
          nonInteractive: true,
        });
        matchedLogin = found[0] ?? null;
        if (!matchedLogin || matchedLogin.origin !== origin) {
          throw agentError("credential_not_found", `Credential handle "${resolvedHandle}" does not match origin ${origin}`);
        }
      } else {
        const found = await logins.searchLoginsAsync({
          origin,
          stratacatBrandUuid: session.brandUuid,
          nonInteractive: true,
        });
        if (!found.length) {
          throw agentError("credential_not_found", `No saved credentials for ${origin} in this brand`);
        }
        if (found.length > 1) {
          throw agentError(
            "credential_ambiguous",
            `Found ${found.length} saved credentials for ${origin}; call credential.list and specify cred`,
            { count: found.length },
          );
        }
        matchedLogin = found[0];
        const guid = matchedLogin.QueryInterface?.(Ci.nsILoginMetaInfo)?.guid ?? matchedLogin.guid;
        resolvedHandle = this._handleForGuid(session, guid);
      }
    } catch (ex) {
      if (isVaultLockedError(ex)) {
        throw this._vaultLockedError();
      }
      throw ex;
    }

    if (matchedLogin.formActionOrigin && formActionOrigin && matchedLogin.formActionOrigin !== formActionOrigin) {
      throw agentError(
        "secret_origin_mismatch",
        "Form action origin does not match the saved credential's formActionOrigin",
      );
    }

    // Re-check lease immediately before entering authPhase and filling.
    this.leaseController.assertMutable(session, record);
    this.leaseController.enterAuthPhase(record, { origin });

    const leaseEpoch = numberOrZero(record.leaseEpoch ?? session.leaseEpoch);
    const expectedSnapshotGen = numberOrZero(record.snapshotGen);

    if (username_ref && usernameInspected && matchedLogin.username) {
      const uFill = await actor.fillSecretValue({
        ref: username_ref,
        field: "username",
        secret_value: matchedLogin.username,
        expected_origin: origin,
        expected_inner_window_id: innerWindowId,
        submit: false,
        expectedSnapshotGen,
        leaseEpoch,
      });
      if (!uFill || uFill.outcome !== "filled") {
        throw agentError(
          uFill?.outcome === "stale_ref" ? "stale_ref" : "input_failed",
          uFill?.detail || "Failed to fill username field",
        );
      }
    }

    const pFill = await actor.fillSecretValue({
      ref: password_ref,
      field: "password",
      secret_value: matchedLogin.password,
      expected_origin: origin,
      expected_inner_window_id: innerWindowId,
      submit: Boolean(submit),
      expectedSnapshotGen,
      leaseEpoch,
    });
    if (!pFill || pFill.outcome !== "filled") {
      throw agentError(
        pFill?.outcome === "stale_ref" ? "stale_ref" : "input_failed",
        pFill?.detail || "Failed to fill password field",
      );
    }

    try {
      logins.recordPasswordUseAsync?.(matchedLogin, false, "FormLogin", true)?.catch?.(() => {});
    } catch {}

    // Coarse response: intentionally omits password length and any secret-derived text.
    const result = { outcome: "filled", cred: resolvedHandle };
    if (this._attachAfterPayload && after && after !== "none") {
      return this._attachAfterPayload(session, record, result, { after, after_max_bytes });
    }
    return result;
  }

  async generatePassword(session, params = {}) {
    return this.credentialGeneratePassword(session, params);
  }

  async credentialGeneratePassword(session, {
    tab_id,
    password_ref = "",
    confirm_ref = "",
    username_ref = "",
    username = "",
    request_id = "",
    length = 20,
    submit = false,
    after = "none",
    after_max_bytes = 2048,
  } = {}) {
    this._requireProfilePasswordsEnabled(session);
    const reqId = String(request_id || "").trim();
    if (!reqId) {
      throw agentError("invalid_params", "request_id is required for credential.generate_password", { rpcCode: -32602 });
    }
    const record = this._tabResolver(session, tab_id);
    this.leaseController.assertMutable(session, record);
    const origin = this._verifiedTabOrigin(session, record);
    const logins = this._logins();
    if (!logins) {
      throw agentError("storage_unavailable", "Firefox LoginManager is unavailable");
    }

    // Refuse upfront if Primary Password is locked so we never create an unsaved account.
    const vs = this.vaultStatus();
    if (!vs.unlocked) {
      throw this._vaultLockedError(vs);
    }

    const { actor, inspected } = await this._inspectTarget(session, record, password_ref, {
      requirePassword: true,
    });
    if (inspected.origin !== origin) {
      throw agentError("secret_origin_mismatch", "Password field frame origin does not match verified tab origin");
    }
    const innerWindowId = numberOrZero(inspected.inner_window_id);
    const formActionOrigin = inspected.form_action_origin || origin;

    if (confirm_ref) {
      const c = await this._inspectTarget(session, record, confirm_ref, { requirePassword: true });
      if (c.inspected.origin !== origin || numberOrZero(c.inspected.inner_window_id) !== innerWindowId) {
        throw agentError("secret_origin_mismatch", "Confirm password field must belong to the same verified document");
      }
    }

    let resolvedUsername = String(username || "");
    if (username_ref) {
      const u = await this._inspectTarget(session, record, username_ref, { requirePassword: false });
      if (u.inspected.origin !== origin || numberOrZero(u.inspected.inner_window_id) !== innerWindowId) {
        throw agentError("secret_origin_mismatch", "Username field must belong to the same verified document");
      }
      if (!resolvedUsername && u.inspected.non_sensitive_value) {
        resolvedUsername = String(u.inspected.non_sensitive_value);
      }
    }

    const idempotencyKey = `${session.brandUuid}\0${origin}\0${reqId}`;
    let savedLogin = null;
    let created = false;
    const cached = this._generatedRequests.get(idempotencyKey);
    if (cached?.guid) {
      try {
        const existing = await logins.searchLoginsAsync({
          guid: cached.guid,
          stratacatBrandUuid: session.brandUuid,
          nonInteractive: true,
        });
        if (existing.length && existing[0].origin === origin) {
          savedLogin = existing[0];
          created = false;
        }
      } catch (ex) {
        if (isVaultLockedError(ex)) {
          throw this._vaultLockedError();
        }
        throw ex;
      }
    }

    if (!savedLogin) {
      const vsBeforeSave = this.vaultStatus();
      if (!vsBeforeSave.unlocked) {
        throw this._vaultLockedError(vsBeforeSave);
      }
      const password = typeof this._passwordGenerator === "function"
        ? this._passwordGenerator(length)
        : defaultGenerateStrongPassword(length);
      const loginInfo = this._createLoginInfo({
        origin,
        formActionOrigin,
        username: resolvedUsername,
        password,
        brandUuid: session.brandUuid,
      });
      try {
        const addFn = typeof logins.addLoginNonInteractiveAsync === "function"
          ? l => logins.addLoginNonInteractiveAsync(l)
          : l => logins.addLoginAsync(l);
        savedLogin = await addFn(loginInfo);
        created = true;
      } catch (ex) {
        if (isVaultLockedError(ex)) {
          throw this._vaultLockedError();
        }
        if (isDuplicateLoginError(ex)) {
          throw agentError(
            "credential_ambiguous",
            `A saved login already exists for ${origin} with this username; refusing to overwrite`,
          );
        }
        throw ex;
      }
      const savedGuid = savedLogin.QueryInterface?.(Ci.nsILoginMetaInfo)?.guid ?? savedLogin.guid;
      this._generatedRequests.set(idempotencyKey, { guid: savedGuid, username: resolvedUsername });
    }

    const guid = savedLogin.QueryInterface?.(Ci.nsILoginMetaInfo)?.guid ?? savedLogin.guid;
    const handle = this._handleForGuid(session, guid);

    this.leaseController.assertMutable(session, record);
    this.leaseController.enterAuthPhase(record, { origin });

    const leaseEpoch = numberOrZero(record.leaseEpoch ?? session.leaseEpoch);
    const expectedSnapshotGen = numberOrZero(record.snapshotGen);

    if (username_ref && username) {
      const uFill = await actor.fillSecretValue({
        ref: username_ref,
        field: "username",
        secret_value: String(username),
        expected_origin: origin,
        expected_inner_window_id: innerWindowId,
        submit: false,
        expectedSnapshotGen,
        leaseEpoch,
      });
      if (!uFill || uFill.outcome !== "filled") {
        throw agentError(
          uFill?.outcome === "stale_ref" ? "stale_ref" : "input_failed",
          uFill?.detail || "Failed to fill username field",
        );
      }
    }

    const pFill = await actor.fillSecretValue({
      ref: password_ref,
      field: "password",
      secret_value: savedLogin.password,
      expected_origin: origin,
      expected_inner_window_id: innerWindowId,
      submit: Boolean(submit && !confirm_ref),
      expectedSnapshotGen,
      leaseEpoch,
    });
    if (!pFill || pFill.outcome !== "filled") {
      throw agentError(
        pFill?.outcome === "stale_ref" ? "stale_ref" : "input_failed",
        pFill?.detail || "Failed to fill generated password",
      );
    }

    if (confirm_ref) {
      const cFill = await actor.fillSecretValue({
        ref: confirm_ref,
        field: "password",
        secret_value: savedLogin.password,
        expected_origin: origin,
        expected_inner_window_id: innerWindowId,
        submit: Boolean(submit),
        expectedSnapshotGen,
        leaseEpoch,
      });
      if (!cFill || cFill.outcome !== "filled") {
        throw agentError(
          cFill?.outcome === "stale_ref" ? "stale_ref" : "input_failed",
          cFill?.detail || "Failed to fill confirm password field",
        );
      }
    }

    const result = { outcome: "filled", cred: handle, created };
    if (this._attachAfterPayload && after && after !== "none") {
      return this._attachAfterPayload(session, record, result, { after, after_max_bytes });
    }
    return result;
  }
}
