import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadGeckoModule } from "./_helpers/load_gecko_module.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const COMP_DIR = path.join(REPO_ROOT, "overlay/browser/components/brandbrowser");
const PWM_FILES = [
  "LoginHelper.sys.mjs",
  "LoginInfo.sys.mjs",
  "crypto-SDR.sys.mjs",
  "storage-json.sys.mjs",
];

let cachedPwmDir;
let tempPwmRoot = null;

after(() => {
  if (tempPwmRoot) {
    fs.rmSync(tempPwmRoot, { recursive: true, force: true });
    tempPwmRoot = null;
  }
});

function resolvePasswordMgrDir() {
  if (cachedPwmDir !== undefined) {
    return cachedPwmDir;
  }
  const buildSrcPwmDir = path.join(REPO_ROOT, "build/src/toolkit/components/passwordmgr");
  if (PWM_FILES.every(file => fs.existsSync(path.join(buildSrcPwmDir, file)))) {
    cachedPwmDir = buildSrcPwmDir;
    return cachedPwmDir;
  }

  const lockPath = path.join(REPO_ROOT, "upstream.lock");
  if (!fs.existsSync(lockPath)) {
    cachedPwmDir = null;
    return null;
  }
  const lockText = fs.readFileSync(lockPath, "utf8");
  const tarball = lockText.match(/^UPSTREAM_TARBALL="?([^"\r\n]+)"?$/m)?.[1];
  const extractedName = lockText.match(/^UPSTREAM_EXTRACTED_DIR="?([^"\r\n]+)"?$/m)?.[1];
  if (!tarball || !extractedName) {
    cachedPwmDir = null;
    return null;
  }
  const tarballPath = path.join(REPO_ROOT, "build/downloads", tarball);
  if (!fs.existsSync(tarballPath)) {
    cachedPwmDir = null;
    return null;
  }

  tempPwmRoot = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-pwm-test-"));
  const members = PWM_FILES.map(file => `${extractedName}/toolkit/components/passwordmgr/${file}`);
  execFileSync("tar", ["-xJf", tarballPath, "-C", tempPwmRoot, ...members], {
    stdio: "pipe",
  });
  const extractedDir = path.join(tempPwmRoot, extractedName);
  const seriesPath = path.join(REPO_ROOT, "patches/series");
  const includeArgs = PWM_FILES.map(file => `--include=toolkit/components/passwordmgr/${file}`);
  for (const rawLine of fs.readFileSync(seriesPath, "utf8").split(/\r?\n/)) {
    const entry = rawLine.trim();
    if (!entry || entry.startsWith("#")) continue;
    const patchPath = path.join(REPO_ROOT, "patches", entry);
    if (!fs.existsSync(patchPath)) continue;
    const patchText = fs.readFileSync(patchPath, "utf8");
    if (!PWM_FILES.some(file => patchText.includes(`toolkit/components/passwordmgr/${file}`))) {
      continue;
    }
    execFileSync("git", ["-C", extractedDir, "apply", "--unsafe-paths", ...includeArgs, patchPath], {
      stdio: "pipe",
    });
  }

  const pwmDir = path.join(extractedDir, "toolkit/components/passwordmgr");
  cachedPwmDir = PWM_FILES.every(file => fs.existsSync(path.join(pwmDir, file))) ? pwmDir : null;
  return cachedPwmDir;
}

function makePasswordMgrHarness({ hasPrimaryPassword = false, unlocked = true, pwmDir } = {}) {
  let tokenHasPassword = hasPrimaryPassword;
  let tokenLoggedIn = unlocked;
  let promptCalls = 0;
  let uuidCounter = 0;
  const savedStore = {
    path: "/tmp/test-logins.json",
    data: {
      nextId: 1,
      logins: [],
      potentiallyVulnerablePasswords: [],
    },
    ensureDataReady() {},
    async load() {},
    saveSoon() {},
  };

  class MockPropertyBag {
    constructor(obj = {}) {
      this._map = new Map(Object.entries(obj));
    }
    setProperty(k, v) { this._map.set(k, v); }
    getProperty(k) {
      if (!this._map.has(k)) throw new Error(`Missing prop ${k}`);
      return this._map.get(k);
    }
    get enumerator() {
      return Array.from(this._map.entries()).map(([name, value]) => ({ name, value }));
    }
  }

  class MockLoginInfo {}
  const Ci = {
    nsILoginInfo: MockLoginInfo,
    nsILoginMetaInfo: Symbol("nsILoginMetaInfo"),
    nsIPropertyBag: MockPropertyBag,
    nsIPropertyBag2: Symbol("nsIPropertyBag2"),
    nsIWritablePropertyBag: MockPropertyBag,
    nsIWritablePropertyBag2: Symbol("nsIWritablePropertyBag2"),
    nsILoginManagerCrypto: { ENCTYPE_SDR: 1 },
    nsIPKCS11Token: Symbol("nsIPKCS11Token"),
    nsISupportsString: Symbol("nsISupportsString"),
    nsISecretDecoderRing: Symbol("nsISecretDecoderRing"),
    nsIScriptableUnicodeConverter: Symbol("nsIScriptableUnicodeConverter"),
    nsISupports: Symbol("nsISupports"),
    nsIMutableArray: Symbol("nsIMutableArray"),
  };
  const Cr = {
    NS_ERROR_FAILURE: 0x80004005,
    NS_ERROR_ABORT: 0x80004004,
    NS_ERROR_NOT_AVAILABLE: 0x80040111,
    NS_ERROR_INVALID_ARG: 0x80070057,
  };
  const Components = {
    ID: id => id,
    Exception(msg, resultOrOpts) {
      const err = new Error(msg);
      if (typeof resultOrOpts === "number") err.result = resultOrOpts;
      else if (resultOrOpts && typeof resultOrOpts === "object") Object.assign(err, resultOrOpts);
      return err;
    },
  };

  const mockToken = {
    get hasPassword() { return tokenHasPassword; },
    get isLoggedIn() { return tokenLoggedIn; },
  };
  const mockDecoderRing = {
    encryptString(s) {
      if (tokenHasPassword && !tokenLoggedIn) {
        promptCalls++;
        throw Components.Exception("Prompt triggered while locked!", Cr.NS_ERROR_FAILURE);
      }
      return `enc:${Buffer.from(s, "utf8").toString("base64")}`;
    },
    decryptString(c) {
      if (tokenHasPassword && !tokenLoggedIn) {
        promptCalls++;
        throw Components.Exception("Prompt triggered while locked!", Cr.NS_ERROR_NOT_AVAILABLE);
      }
      if (!String(c).startsWith("enc:")) throw Components.Exception("Bad cipher", Cr.NS_ERROR_FAILURE);
      return Buffer.from(String(c).slice(4), "base64").toString("utf8");
    },
    async asyncEncryptStrings(arr) { return arr.map(s => s == null ? null : this.encryptString(s)); },
    async asyncDecryptStrings(arr) { return arr.map(s => s == null ? null : this.decryptString(s)); },
  };

  let LoginInfoCtor;
  let cryptoInstance;
  let storageInstance;

  const Cc = {
    "@mozilla.org/psm;1": { getService: () => ({}) },
    "@mozilla.org/security/internalkeytoken;1": { createInstance: () => mockToken },
    "@mozilla.org/security/sdr;1": { getService: () => mockDecoderRing },
    "@mozilla.org/intl/scriptableunicodeconverter": {
      createInstance: () => ({
        charset: "UTF-8",
        ConvertFromUnicode: s => s,
        Finish: () => "",
        ConvertToUnicode: s => s,
      }),
    },
    "@mozilla.org/login-manager/crypto/SDR;1": { getService: () => cryptoInstance },
    "@mozilla.org/login-manager/loginInfo;1": {
      createInstance: () => new LoginInfoCtor(),
    },
    "@mozilla.org/hash-property-bag;1": { createInstance: () => new MockPropertyBag() },
    "@mozilla.org/supports-string;1": { createInstance: () => ({ data: "", toString() { return this.data; } }) },
    "@mozilla.org/array;1": { createInstance: () => ({ _items: [], appendElement(el) { this._items.push(el); }, GetElementAt(i) { return this._items[i]; } }) },
  };

  const observers = [];
  const Services = {
    appinfo: { processType: 0, PROCESS_TYPE_DEFAULT: 0 },
    ppmm: { sharedData: { set() {} } },
    prefs: {
      getBoolPref: () => false,
      getIntPref: () => 0,
      getStringPref: () => "",
      getCharPref: () => "",
      getPrefType: () => 0,
      addObserver() {},
      getBranch() { return this; },
    },
    obs: {
      addObserver() {},
      removeObserver() {},
      notifyObservers(_subj, topic, data) { observers.push({ topic, data }); },
    },
    uuid: {
      generateUUID: () => ({ toString: () => `{00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, "0")}}` }),
    },
    io: {
      newURI(spec) {
        const u = new URL(spec);
        return { scheme: u.protocol.slice(0, -1), host: u.hostname, port: Number(u.port || -1), hostPort: u.host };
      },
    },
    eTLD: {
      getBaseDomain: uri => uri.host,
      hasRootDomain: () => false,
    },
    dirsvc: { get: () => ({ path: "/tmp" }) },
    get logins() { return storageInstance; },
  };

  const ChromeUtils = {
    generateQI: () => function() { return this; },
    defineESModuleGetters(target, map) {
      for (const [k, uri] of Object.entries(map)) {
        Object.defineProperty(target, k, {
          configurable: true,
          get() {
            if (uri.endsWith("LoginHelper.sys.mjs")) return helperMod.LoginHelper;
            if (uri.endsWith("LoginStore.sys.mjs")) return function() { return savedStore; };
            if (uri.endsWith("FxAccountsCommon.sys.mjs")) {
              return k === "FXA_PWDMGR_HOST" ? "chrome://FirefoxAccounts" : "Firefox Accounts credentials";
            }
            return {};
          },
        });
      }
    },
    defineLazyGetter(target, name, fn) {
      Object.defineProperty(target, name, { configurable: true, get: fn });
    },
    shallowClone: obj => ({ ...obj }),
  };

  const globals = {
    Cc,
    Ci,
    Cr,
    Components,
    Services,
    ChromeUtils,
    Glean: {
      pwmgr: {
        numSavedPasswords: { set() {} },
        savingEnabled: { set() {} },
      },
    },
    PathUtils: { join: (...parts) => parts.join("/") },
    console: { ...console, createInstance: () => ({ log() {}, debug() {}, warn() {}, error() {} }) },
  };

  const sharedStub = {
    Logic: {
      getLoginOrigin: s => { try { return new URL(s).origin; } catch { return ""; } },
      getFormActionOrigin: () => "",
      isPasswordFieldType: () => true,
      isUsernameFieldType: () => false,
    },
  };
  const mocks = {
    "resource://gre/modules/LoginManager.shared.sys.mjs": sharedStub,
    "resource://gre/modules/XPCOMUtils.sys.mjs": { XPCOMUtils: { defineLazyPreferenceGetter() {} } },
  };

  const helperMod = loadGeckoModule(path.join(pwmDir, "LoginHelper.sys.mjs"), mocks, globals);
  const loginInfoMod = loadGeckoModule(path.join(pwmDir, "LoginInfo.sys.mjs"), mocks, globals);
  LoginInfoCtor = loginInfoMod.nsLoginInfo;
  // Make `instanceof Ci.nsILoginInfo` work for nsLoginInfo instances.
  Object.setPrototypeOf(LoginInfoCtor.prototype, MockLoginInfo.prototype);

  const cryptoMod = loadGeckoModule(path.join(pwmDir, "crypto-SDR.sys.mjs"), mocks, globals);
  cryptoInstance = new cryptoMod.LoginManagerCrypto_SDR();

  const storageMod = loadGeckoModule(path.join(pwmDir, "storage-json.sys.mjs"), mocks, globals);
  storageInstance = new storageMod.LoginManagerStorage_json();
  storageInstance._store = savedStore;

  const makeLogin = ({ origin, username, password, brandUuid = "", formActionOrigin = "" }) => {
    const l = new LoginInfoCtor();
    l.init(origin, formActionOrigin, null, username, password, "", "");
    l.stratacatBrandUuid = brandUuid;
    return l;
  };

  return {
    storage: storageInstance,
    crypto: cryptoInstance,
    store: savedStore,
    makeLogin,
    token: mockToken,
    setVaultState({ hasPassword, loggedIn }) {
      if (hasPassword !== undefined) tokenHasPassword = hasPassword;
      if (loggedIn !== undefined) tokenLoggedIn = loggedIn;
    },
    getPromptCalls: () => promptCalls,
    resetPromptCalls: () => { promptCalls = 0; },
    Ci,
    Cr,
  };
}

test("v1.5: Partitioned LoginStore property test across 3 brands + unstamped legacy records", async t => {
  const pwmDir = resolvePasswordMgrDir();
  if (!pwmDir) {
    t.skip("requires build/src or cached Firefox ESR tarball in build/downloads");
    return;
  }
  const h = makePasswordMgrHarness({ hasPrimaryPassword: false, unlocked: true, pwmDir });
  const brands = ["brand-alpha", "brand-beta", "brand-gamma"];

  // Seed a pre-v1.5 unstamped legacy login directly in logins.json.
  h.store.data.logins.push({
    id: h.store.data.nextId++,
    hostname: "https://app.example",
    httpRealm: null,
    formSubmitURL: "",
    usernameField: "",
    passwordField: "",
    encryptedUsername: h.crypto.encrypt("legacy@example.com"),
    encryptedPassword: h.crypto.encrypt("LegacySecret!123"),
    guid: "{legacy-guid-0001}",
    encType: 1,
    timeCreated: 1000,
    timeLastUsed: 1000,
    timePasswordChanged: 1000,
    timesUsed: 1,
    stratacatBrandUuid: "",
  });

  // Unscoped queries ALWAYS fail closed (including dropping legacy unstamped logins).
  assert.equal((await h.storage.getAllLogins()).length, 0);
  assert.equal((await h.storage.searchLoginsAsync({ origin: "https://app.example" })).length, 0);
  assert.equal((await h.storage.searchLoginsMetadata({ origin: "https://app.example" })).length, 0);

  // Adding a user login without stratacatBrandUuid is rejected.
  await assert.rejects(
    () => h.storage.addLoginsAsync([h.makeLogin({ origin: "https://app.example", username: "u", password: "p", brandUuid: "" })]),
    /stratacatBrandUuid/,
  );

  // Add identical (origin, username) credentials across all 3 brands without colliding!
  const createdByBrand = new Map();
  for (const b of brands) {
    const [added] = await h.storage.addLoginsAsync([
      h.makeLogin({ origin: "https://app.example", username: "shared@example.com", password: `pw-${b}-1`, brandUuid: b }),
    ]);
    createdByBrand.set(b, added);
    assert.equal(added.stratacatBrandUuid, b);
  }

  // Each brand sees ONLY its own password and NEVER sees other brands or legacy logins.
  for (const b of brands) {
    const found = await h.storage.searchLoginsAsync({ origin: "https://app.example", stratacatBrandUuid: b });
    assert.equal(found.length, 1);
    assert.equal(found[0].password, `pw-${b}-1`);
    assert.equal(found[0].stratacatBrandUuid, b);
  }

  // Cross-brand GUID lookup fails closed.
  const alphaGuid = createdByBrand.get("brand-alpha").guid;
  assert.equal(
    (await h.storage.searchLoginsAsync({ guid: alphaGuid, stratacatBrandUuid: "brand-beta" })).length,
    0,
  );

  // recordPasswordUseAsync & modifyLoginAsync preserve stratacatBrandUuid.
  const alphaLogin = createdByBrand.get("brand-alpha");
  await h.storage.recordPasswordUseAsync(alphaLogin);
  const afterUse = await h.storage.searchLoginsAsync({ guid: alphaGuid, stratacatBrandUuid: "brand-alpha" });
  assert.equal(afterUse.length, 1);
  assert.equal(afterUse[0].timesUsed, 2);
  assert.equal(afterUse[0].stratacatBrandUuid, "brand-alpha");

  // Reassigning stratacatBrandUuid via modifyLoginAsync is rejected.
  const reassignLogin = afterUse[0].clone();
  reassignLogin.stratacatBrandUuid = "brand-beta";
  await assert.rejects(
    () => h.storage.modifyLoginAsync(afterUse[0], reassignLogin),
    /Cannot reassign stratacatBrandUuid/,
  );

  // Removing Brand Beta's identical login leaves Brand Alpha and Brand Gamma intact.
  await h.storage.removeLoginAsync(createdByBrand.get("brand-beta"));
  assert.equal((await h.storage.searchLoginsAsync({ origin: "https://app.example", stratacatBrandUuid: "brand-beta" })).length, 0);
  assert.equal((await h.storage.searchLoginsAsync({ origin: "https://app.example", stratacatBrandUuid: "brand-alpha" })).length, 1);
  assert.equal((await h.storage.searchLoginsAsync({ origin: "https://app.example", stratacatBrandUuid: "brand-gamma" })).length, 1);

  // Lock Primary Password: metadata search and removeAllLoginsForBrand still work with ZERO decrypts/prompts!
  h.setVaultState({ hasPassword: true, loggedIn: false });
  h.resetPromptCalls();
  const metaAlpha = await h.storage.searchLoginsMetadata({ origin: "https://app.example", stratacatBrandUuid: "brand-alpha" });
  assert.equal(metaAlpha.length, 1);
  assert.equal(metaAlpha[0].guid, alphaGuid);
  assert.equal(h.getPromptCalls(), 0);

  const removedGamma = await h.storage.removeAllLoginsForBrand("brand-gamma");
  assert.equal(removedGamma, 1);
  assert.equal(h.getPromptCalls(), 0);
  assert.equal((await h.storage.searchLoginsMetadata({ origin: "https://app.example", stratacatBrandUuid: "brand-gamma" })).length, 0);
  assert.equal((await h.storage.searchLoginsMetadata({ origin: "https://app.example", stratacatBrandUuid: "brand-alpha" })).length, 1);
});

test("v1.5: BrandCredentialService Primary Password no-hang, allow_profile_passwords opt-in, fill & generate_password idempotency", async t => {
  const pwmDir = resolvePasswordMgrDir();
  if (!pwmDir) {
    t.skip("requires build/src or cached Firefox ESR tarball in build/downloads");
    return;
  }
  const h = makePasswordMgrHarness({ hasPrimaryPassword: true, unlocked: true, pwmDir });
  const { BrandCredentialService } = loadGeckoModule(
    path.join(COMP_DIR, "agent/BrandCredentialService.sys.mjs"),
    {},
    { Ci: h.Ci, Cr: h.Cr },
  );
  const { BrandAgentLeaseController } = loadGeckoModule(path.join(COMP_DIR, "agent/BrandAgentLeaseController.sys.mjs"));
  const { BrandAgentRegistry } = loadGeckoModule(path.join(COMP_DIR, "agent/BrandAgentRegistry.sys.mjs"));

  // Seed one login in brand-a.
  await h.storage.addLoginNonInteractiveAsync(
    h.makeLogin({ origin: "https://vault.example", username: "alice@example.com", password: "SuperSecretCanary!99", brandUuid: "brand-a" }),
  );

  const brands = new Map([
    ["brand-a", { uuid: "brand-a", name: "Alpha", allowProfilePasswords: false }],
  ]);
  const registry = new BrandAgentRegistry();
  const record = {
    id: "tab-1",
    ownerSessionId: "s-1",
    url: "https://vault.example/login",
    state: "active",
    ownership: "agent",
    phase: "active",
    leaseEpoch: 1,
    captureEpoch: 1,
    snapshotGen: 1,
    authPhase: null,
    browser: {
      browsingContext: {
        id: 77,
        agentJobOwnerId: 21,
        currentWindowGlobal: {
          innerWindowId: 500,
          documentPrincipal: { isNullPrincipal: false, originNoSuffix: "https://vault.example" },
        },
      },
    },
  };
  const session = {
    id: "s-1",
    brandUuid: "brand-a",
    brandName: "Alpha",
    jobOwnerId: 21,
    leaseEpoch: 1,
    policyRevision: 1,
    status: "active",
    paused: false,
    tabs: new Map([[record.id, record]]),
    events: { push(ev) { this.items.push(ev); }, items: [] },
  };
  registry.sessions.set(session.id, session);
  registry.tabsById.set(record.id, record);
  registry.jobOwnerIds.set(session.jobOwnerId, session);

  const leaseController = new BrandAgentLeaseController({
    registry,
    policyEnforcer: { publishContentPolicies() {} },
    tabController: { releaseTabInput: async () => {}, clearTabOverrides() {} },
    networkObserver: { suspendTabCapture() {} },
  });

  const filledCalls = [];
  const fakeActor = {
    async inspectSecretTarget({ ref }) {
      return {
        outcome: "ready",
        origin: "https://vault.example",
        form_action_origin: "https://vault.example",
        input_type: ref.includes("user") ? "email" : "password",
        is_sensitive: !ref.includes("user"),
        has_been_type_password: !ref.includes("user"),
        non_sensitive_value: ref.includes("user") ? "newuser@example.com" : "",
        inner_window_id: 500,
      };
    },
    async fillSecretValue(args) {
      filledCalls.push(args);
      return { outcome: "filled", length: args.secret_value.length, field_type: args.field };
    },
  };

  const svc = new BrandCredentialService({
    registry,
    policyEnforcer: { mayLoadDocument: () => ({ allowed: true }) },
    leaseController,
    catalog: { getCachedBrand: uuid => brands.get(uuid) },
    tabResolver: () => record,
    actorResolver: async () => fakeActor,
    loginsService: h.storage,
    tokenResolver: () => h.token,
    loginInfoFactory: opts => h.makeLogin(opts),
  });

  // 1. Default OFF (allow_profile_passwords: false) rejects even when vault is unlocked.
  const stOff = await svc.credentialStatus(session);
  assert.equal(stOff.allow_profile_passwords, false);
  await assert.rejects(
    () => svc.credentialList(session, { tab_id: record.id }),
    err => err.agentCode === "profile_passwords_disabled",
  );
  await assert.rejects(
    () => svc.credentialFill(session, { tab_id: record.id, password_ref: "@f0e2" }),
    err => err.agentCode === "profile_passwords_disabled",
  );

  // 2. Opt-in brand + Primary Password LOCKED: <50ms clean vault_locked with ZERO prompts!
  brands.get("brand-a").allowProfilePasswords = true;
  h.setVaultState({ hasPassword: true, loggedIn: false });
  h.resetPromptCalls();

  const t0 = Date.now();
  const stLocked = await svc.credentialStatus(session);
  assert.equal(stLocked.vault, "locked");
  assert.equal(stLocked.unlocked, false);

  const listLocked = await svc.credentialList(session, { tab_id: record.id });
  assert.equal(listLocked.vault, "locked");
  assert.equal(listLocked.count, 1);
  assert.equal(listLocked.credentials.length, 0);

  await assert.rejects(
    () => svc.credentialFill(session, { tab_id: record.id, password_ref: "@f0e2" }),
    err => err.agentCode === "vault_locked",
  );
  await assert.rejects(
    () => svc.credentialGeneratePassword(session, { tab_id: record.id, password_ref: "@f0e2", request_id: "req-1" }),
    err => err.agentCode === "vault_locked",
  );
  assert.ok(Date.now() - t0 < 200, "locked vault calls must return immediately without hanging");
  assert.equal(h.getPromptCalls(), 0, "Primary Password prompt must NEVER be triggered from agent RPCs");

  // 3. Unlock Primary Password -> list returns opaque handles (no raw GUID, no password), fill enters authPhase & omits length!
  h.setVaultState({ hasPassword: true, loggedIn: true });
  const listed = await svc.credentialList(session, { tab_id: record.id });
  assert.equal(listed.vault, "unlocked");
  assert.equal(listed.count, 1);
  assert.equal(listed.credentials[0].cred, "c1");
  assert.equal(listed.credentials[0].username, "alice@example.com");
  assert.equal(listed.credentials[0].password, undefined);
  assert.equal(listed.credentials[0].guid, undefined);

  const fillRes = await svc.credentialFill(session, {
    tab_id: record.id,
    cred: "c1",
    username_ref: "@f0e1-user",
    password_ref: "@f0e2-pw",
  });
  assert.equal(fillRes.outcome, "filled");
  assert.equal(fillRes.cred, "c1");
  assert.equal(fillRes.length, undefined, "credential.fill response must omit password length");
  assert.equal(record.phase, "auth", "tab enters protected authPhase during credential fill");
  assert.throws(
    () => leaseController.assertReadable(session, record, "pixels"),
    err => err.agentCode === "auth_phase_active",
  );
  assert.equal(filledCalls.length, 2);
  assert.equal(filledCalls[1].secret_value, "SuperSecretCanary!99");

  // End authPhase as if navigation completed, then test generate_password save-before-fill + idempotency.
  leaseController.endAuthPhase(record);
  const gen1 = await svc.credentialGeneratePassword(session, {
    tab_id: record.id,
    username_ref: "@f0e1-user",
    password_ref: "@f0e2-pw",
    confirm_ref: "@f0e3-pw",
    request_id: "signup-flow-1",
    length: 24,
  });
  assert.equal(gen1.outcome, "filled");
  assert.equal(gen1.created, true);
  assert.equal(gen1.cred, "c2");
  const pw1 = filledCalls.at(-1).secret_value;
  assert.equal(pw1.length, 24);
  assert.equal(filledCalls.at(-2).secret_value, pw1, "confirm_ref receives the identical generated password");

  // Retry with same request_id reuses existing saved login (created: false) and same password!
  leaseController.endAuthPhase(record);
  const gen2 = await svc.credentialGeneratePassword(session, {
    tab_id: record.id,
    password_ref: "@f0e2-pw",
    request_id: "signup-flow-1",
  });
  assert.equal(gen2.created, false);
  assert.equal(gen2.cred, "c2");
  assert.equal(filledCalls.at(-1).secret_value, pw1);

  leaseController.shutdown();
  svc.shutdown();
});

test("v1.5: BrandAgentActivityService scopes bookmarks, history, and download history strictly to brand", async () => {
  const { BrandAgentActivityService } = loadGeckoModule(path.join(COMP_DIR, "agent/BrandAgentActivityService.sys.mjs"));

  const ownedIds = new Set(["bm-a1"]);
  const removed = [];
  const inserted = [];
  const svc = new BrandAgentActivityService({
    bookmarks: {
      async listBookmarksForBrand(uuid) {
        return uuid === "brand-a"
          ? [
              { id: "bm-a1", url: "https://docs.example/a", title: "Alpha Docs" },
              { id: "bm-a2", url: "https://other.example/b", title: "Other" },
            ]
          : [];
      },
      async ensureBrandFolder(uuid) { return `folder-${uuid}`; },
      async isBookmarkInBrand(id, uuid) { return uuid === "brand-a" && ownedIds.has(id); },
    },
    placesBookmarks: {
      async insert(item) {
        inserted.push(item);
        return { guid: "bm-new", url: item.url, title: item.title };
      },
      async remove(id) { removed.push(id); },
    },
    activityStore: {
      async searchHistory(uuid, query) {
        if (uuid !== "brand-a") return [];
        return [
          { url: "https://alpha.example/page1", title: `Match ${query}`, timestamp: 2000 },
          { url: "https://alpha.example/page2", title: "Second", timestamp: 1000 },
        ];
      },
      async listDownloads(uuid) {
        if (uuid !== "brand-a") return [];
        return [
          { id: "dl-1", name: "report.pdf", targetPath: "/home/secret/report.pdf", url: "https://alpha.example/r.pdf", timestamp: 3000 },
        ];
      },
    },
  });

  const sessionA = { brandUuid: "brand-a" };
  const listed = await svc.listBookmarks(sessionA, { query: "docs" });
  assert.equal(listed.bookmarks.length, 1);
  assert.equal(listed.bookmarks[0].id, "bm-a1");

  const added = await svc.addBookmark(sessionA, { url: "https://news.example/", title: "News" });
  assert.equal(added.ok, true);
  assert.equal(inserted[0].parentGuid, "folder-brand-a");

  await assert.rejects(
    () => svc.addBookmark(sessionA, { url: "javascript:alert(1)" }),
    err => err.agentCode === "invalid_url",
  );

  // Cross-brand bookmark deletion is rejected via isBookmarkInBrand.
  await assert.rejects(
    () => svc.removeBookmark(sessionA, { id: "bm-brand-b" }),
    err => err.agentCode === "unauthorized_scope",
  );
  assert.equal(removed.length, 0);

  const rem = await svc.removeBookmark(sessionA, { id: "bm-a1" });
  assert.equal(rem.removed, true);
  assert.deepEqual(removed, ["bm-a1"]);

  const hist = await svc.searchHistory(sessionA, { query: "alpha", limit: 1 });
  assert.equal(hist.history.length, 1);
  assert.equal(hist.next_cursor, 1);

  const dl = await svc.downloadsHistory(sessionA, {});
  assert.equal(dl.downloads.length, 1);
  assert.equal(dl.downloads[0].name, "report.pdf");
  assert.equal(dl.downloads[0].targetPath, undefined, "downloads.history must not leak host filesystem paths");
});
