import { FileUtils } from "resource://gre/modules/FileUtils.sys.mjs";
import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  AGENT_CAPABILITIES,
  AGENT_PROTOCOL_VERSION,
  AGENT_SERVER_VERSION,
  METHOD_META,
  NdjsonFramer,
  computeAgentSocketLayout,
  isControlLaneMethod,
  isRpcMethod,
  lookupErrorMeta,
  makeRpcErrorResponse,
  makeRpcResult,
  validateRpcRequest,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";
import {
  authorizeRpcCall,
  constantTimeStringEqual,
  parseClientAclDocument,
} from "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs";
import {
  normalizedBrandSlug,
} from "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs";
import { BrandAgentAudit } from "resource:///modules/brandbrowser/BrandAgentAudit.sys.mjs";
import { BrandAgentManager } from "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs";

const lazy = {};
if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.defineESModuleGetters === "function") {
  ChromeUtils.defineESModuleGetters(lazy, {
    BrandCatalog: "resource:///modules/brandbrowser/BrandCatalog.sys.mjs",
  });
}

const SHUTDOWN_TOPICS = ["quit-application-granted", "quit-application", "xpcom-shutdown"];
const ENABLED_PREF = "stratacat.agent.enabled";
const MANAGEMENT_PREF = "stratacat.agent.management.enabled";
const REQUIRE_CLIENT_TOKENS_PREF = "stratacat.agent.requireClientTokens";
const SOCKET_DIR_PREF = "stratacat.agent.socketDir";
const INSTANCE_NAME_PREF = "stratacat.agent.instanceName";
const ENABLE_ENV = "STRATACAT_ENABLE_AGENT";
const LEGACY_ENABLE_ENV = "BRANDBROWSER_ENABLE_AGENT";
const MANAGEMENT_ENV = "STRATACAT_AGENT_MANAGEMENT";
const REQUIRE_CLIENT_TOKENS_ENV = "STRATACAT_AGENT_REQUIRE_CLIENT_TOKENS";
const SOCKET_DIR_ENV = "STRATACAT_AGENT_SOCKET_DIR";
const INSTANCE_ENV = "STRATACAT_INSTANCE_NAME";
const MANAGEMENT_TOKEN_FILENAME = "agent-management.token";
const CLIENT_TOKENS_DIRNAME = "agent.tokens";
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_OUTPUT_QUEUE_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_CLIENTS = 128;
const AUTH_DEADLINE_MS = 5000;

const encoder = new TextEncoder();

function safeNormalizedBrandSlug(name) {
  if (typeof normalizedBrandSlug === "function") {
    return normalizedBrandSlug(name);
  }
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

function aclHasSessionScope(acl) {
  const scopes = Array.isArray(acl?.scopes) ? acl.scopes : [];
  return scopes.includes("session") || scopes.includes("read");
}

function isStandaloneWildcardAcl(acl) {
  return Boolean(
    acl &&
    Array.isArray(acl.brands) &&
    acl.brands.length === 1 &&
    acl.brands[0] === "*",
  );
}

function isBrandAllowedByAclWithCatalog(acl, targetBrand, allBrands = []) {
  if (!acl) {
    return true;
  }
  if (isStandaloneWildcardAcl(acl)) {
    return true;
  }
  if (!targetBrand || typeof targetBrand !== "object") {
    return false;
  }
  const rawBrands = Array.isArray(acl.brands) ? acl.brands : [];
  const catalogList = Array.isArray(allBrands) ? allBrands : [];
  const targetUuid = String(targetBrand.uuid ?? "").trim().toLowerCase();
  const targetName = String(targetBrand.name ?? "").trim().toLowerCase();
  const targetSlug = String(targetBrand.slug ?? "").trim().toLowerCase();
  const targetDerivedSlug = targetName ? safeNormalizedBrandSlug(targetBrand.name) : "";

  for (const rawAllowed of rawBrands) {
    const allowed = String(rawAllowed ?? "").trim();
    if (!allowed || allowed === "*") {
      continue;
    }
    const allowedLower = allowed.toLowerCase();
    const hasExactUuidOwner = catalogList.some(
      b => String(b?.uuid ?? "").trim().toLowerCase() === allowedLower,
    );
    if (hasExactUuidOwner) {
      if (targetUuid && targetUuid === allowedLower) {
        return true;
      }
      continue;
    }
    if (
      (targetUuid && targetUuid === allowedLower) ||
      (targetSlug && targetSlug === allowedLower) ||
      (targetName && targetName === allowedLower) ||
      (targetDerivedSlug && targetDerivedSlug === allowedLower)
    ) {
      return true;
    }
  }
  return false;
}

function findBrandInCatalog4Pass(brands, identifier) {
  const key = String(identifier ?? "").trim();
  if (!key || !Array.isArray(brands) || !brands.length) {
    return null;
  }
  const lower = key.toLowerCase();
  return (
    brands.find(b => String(b?.uuid ?? "").trim().toLowerCase() === lower) ??
    brands.find(b => String(b?.name ?? "").trim().toLowerCase() === lower) ??
    brands.find(b => {
      const slug = String(b?.slug ?? "").trim().toLowerCase();
      return Boolean(slug && slug === lower);
    }) ??
    brands.find(b => {
      const derived = safeNormalizedBrandSlug(b?.name);
      return Boolean(derived && derived === lower);
    }) ??
    null
  );
}

function findBrandCatalogOrder(brands, selector) {
  const text = String(selector ?? "").trim();
  if (!text || !Array.isArray(brands) || !brands.length) {
    return null;
  }
  const lower = text.toLowerCase();
  return (
    brands.find(
      b =>
        b?.uuid === text ||
        b?.slug === text ||
        String(b?.name ?? "").toLowerCase() === lower,
    ) ?? null
  );
}

function numberOrZero(value) {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

function sha256Hex(bytes) {
  const hasher = Cc["@mozilla.org/security/hash;1"].createInstance(Ci.nsICryptoHash);
  hasher.init(Ci.nsICryptoHash.SHA256);
  hasher.update(bytes, bytes.length);
  const binary = hasher.finish(false);
  return Array.from(binary, (char) => char.charCodeAt(0).toString(16).padStart(2, "0")).join("");
}

function constantTimeTokenMatch(supplied, expected) {
  const a = String(supplied ?? "");
  const b = String(expected ?? "");
  if (!a || !b) {
    return false;
  }
  try {
    const hashA = sha256Hex(encoder.encode(a));
    const hashB = sha256Hex(encoder.encode(b));
    return constantTimeStringEqual(hashA, hashB) && constantTimeStringEqual(a, b);
  } catch {
    return constantTimeStringEqual(a, b);
  }
}

function sessionExpiredError() {
  const error = new Error("Agent session has expired");
  error.rpcCode = -32001;
  error.agentCode = "session_expired";
  return error;
}

function randomToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)),
    byte => byte.toString(16).padStart(2, "0")).join("");
}

function binaryString(bytes, start, length) {
  let output = "";
  const chunkSize = 0x8000;
  for (let offset = start; offset < start + length; offset += chunkSize) {
    output += String.fromCharCode(...bytes.subarray(offset, Math.min(start + length, offset + chunkSize)));
  }
  return output;
}

function errorCodeFor(ex) {
  if (Number.isInteger(ex?.rpcCode)) {
    return ex.rpcCode;
  }
  if (ex?.agentCode) {
    return lookupErrorMeta(ex.agentCode).rpc_code;
  }
  return -32000;
}

function errorDataFor(ex) {
  if (!ex?.agentCode && ex?.agentData === undefined) {
    return undefined;
  }
  const code = ex?.agentCode || "internal_error";
  const meta = lookupErrorMeta(code);
  const payload = {
    agent_code: code,
    retryable: typeof ex?.retryable === "boolean" ? ex.retryable : meta.retryable,
    hint: typeof ex?.hint === "string" && ex.hint ? ex.hint : meta.hint,
  };
  if (ex?.agentData !== undefined) {
    payload.data = ex.agentData;
  }
  return payload;
}

let nextConnectionId = 0;

class AgentClientConnection {
  constructor(server, transport) {
    this.server = server;
    this.transport = transport;
    this.connectionId = `conn-${++nextConnectionId}`;
    this.framer = new NdjsonFramer({ maxLineBytes: MAX_LINE_BYTES });
    this.authenticated = false;
    this.authScope = null;
    this.sessionId = null;
    this.clientAcl = null;
    this.authenticatedToken = null;
    this._aclRevoked = false;
    this.boundSessionIds = new Set();
    this._boundSessionBrands = new Map();
    this._inFlightSessionBinds = 0;
    this.clientName = "";
    this.clientId = "";
    this.closed = false;
    this.pendingRequests = 0;
    this.outputQueue = [];
    this.outputBytes = 0;
    this.outputOffset = 0;
    this.writing = false;
    this.waitingForWritable = false;
    this.inputCallback = {
      onInputStreamReady: (stream) => this.onInputReady(stream),
    };
    this.outputCallback = {
      onOutputStreamReady: () => {
        this.waitingForWritable = false;
        this._pumpOutput();
      },
    };
  }

  start() {
    this.input = this.transport.openInputStream(0, 0, 0).QueryInterface(Ci.nsIAsyncInputStream);
    this.output = this.transport.openOutputStream(0, 0, 0).QueryInterface(Ci.nsIAsyncOutputStream);
    this.binaryInput = Cc["@mozilla.org/binaryinputstream;1"].createInstance(Ci.nsIBinaryInputStream);
    this.binaryInput.setInputStream(this.input);
    this.authTimer = setTimeout(() => this.close(), AUTH_DEADLINE_MS);
    this._waitInput();
  }

  _clearAuthTimer() {
    if (this.authTimer != null) {
      clearTimeout(this.authTimer);
      this.authTimer = null;
    }
  }

  _waitInput() {
    if (!this.closed) {
      this.input.asyncWait(this.inputCallback, 0, 1, Services.tm.mainThread);
    }
  }

  onInputReady(stream) {
    if (this.closed) {
      return;
    }
    try {
      const available = Math.min(Number(stream.available()), READ_CHUNK_BYTES);
      if (!available) {
        this.close();
        return;
      }
      const buffer = new ArrayBuffer(available);
      this.binaryInput.readArrayBuffer(available, buffer);
      const frames = this.framer.push(new Uint8Array(buffer));
      for (const frame of frames) {
        if (++this.pendingRequests > 128) {
          this.close();
          return;
        }
        // Serialize pre-auth frames (including pipelined auth + first RPC) on _authChain
        // so pipelined requests cannot race async ACL reload or auth completion (#16).
        const runFrame = () => this._processFrame(frame).catch(() => this.close()).finally(() => {
          this.pendingRequests--;
        });
        if (!this.authenticated || this._authPending) {
          this._authChain = (this._authChain ?? Promise.resolve()).then(runFrame);
        } else {
          runFrame();
        }
      }
      this._waitInput();
    } catch (ex) {
      if (!this.closed) {
        if (ex.result !== Cr.NS_BASE_STREAM_CLOSED) {
          this._sendProtocolError(null, -32700, "Parse error");
        }
        this.close();
      }
    }
  }

  async _processFrame(frame) {
    const validation = validateRpcRequest(frame);
    if (!validation.ok) {
      if (!validation.value?.notification) {
        this._sendProtocolError(frame?.id ?? null, -32600, validation.errors.join("; "));
      }
      return;
    }
    const request = validation.value;
    const startedAt = Date.now();
    try {
      const result = await this._dispatchAuthenticated(request);
      this._recordAudit(request, { outcome: result?.outcome ?? "ok", ms: Date.now() - startedAt, result });
      if (!request.notification) {
        this.send(makeRpcResult(request.id, result));
      }
    } catch (ex) {
      this.server._lastError = String(ex?.message ?? "Agent RPC failed").slice(0, 256);
      this._recordAudit(request, {
        outcome: "error",
        ms: Date.now() - startedAt,
        errorCode: ex?.agentCode ?? "rpc_error",
      });
      if (!request.notification) {
        this.send(makeRpcErrorResponse(
          request.id,
          errorCodeFor(ex),
          ex?.message ?? "Agent RPC failed",
          errorDataFor(ex),
        ));
      }
    }
  }

  _recordAudit(request, { outcome = "ok", ms = 0, result = null, errorCode = null } = {}) {
    if (request.method === "agent.health") {
      return;
    }
    if (request.method === "auth") {
      if (outcome !== "error") {
        return;
      }
      // Record failed auth attempts without leaking any supplied token (#37).
      BrandAgentAudit.record({
        session: "",
        client: this.clientName || this.clientId || this.connectionId,
        brand: "",
        tab: "",
        method: "auth",
        params: {},
        url: "",
        outcome: "error",
        ms,
        errorCode: errorCode || "invalid_token",
      });
      return;
    }
    if (!this.authenticated) {
      return;
    }
    const params = request.params ?? {};
    const sid = String(params.session_id ?? result?.session_id ?? this.sessionId ?? "");
    const sessionSummary = sid
      ? (BrandAgentManager.getSessionSummary?.(sid) ?? BrandAgentManager._sessions?.get?.(sid) ?? null)
      : null;
    const tabId = String(params.tab_id ?? result?.tab_id ?? "");
    const tabRec = tabId && sessionSummary ? sessionSummary.tabs?.get?.(tabId) : null;
    const cachedBrand = sid ? ((this._boundSessionBrands ??= new Map()).get(sid) ?? null) : null;

    let brandUuid = String(
      sessionSummary?.brandUuid ??
      sessionSummary?.brand_uuid ??
      cachedBrand?.uuid ??
      result?.brand_uuid ??
      result?.brand?.uuid ??
      result?.deleted_uuid ??
      "",
    ).trim();
    const rawBrandRef = String(
      sessionSummary?.brandName ??
      sessionSummary?.brand_name ??
      cachedBrand?.name ??
      result?.brand_name ??
      result?.brand?.name ??
      result?.deleted_name ??
      params.brand ??
      params.brand_name ??
      (typeof result?.brand === "string" ? result.brand : "") ??
      "",
    ).trim();

    if (!brandUuid) {
      const cachedBrands = this.server._getCachedCatalogBrands();
      if (typeof result?.brand === "string" && result.brand.trim()) {
        const resultBrandLower = result.brand.trim().toLowerCase();
        const exactResultUuidMatch = cachedBrands.find(
          b => String(b?.uuid ?? "").trim().toLowerCase() === resultBrandLower,
        );
        if (exactResultUuidMatch?.uuid) {
          brandUuid = String(exactResultUuidMatch.uuid).trim();
        }
      }
      if (!brandUuid && rawBrandRef) {
        const matched = findBrandInCatalog4Pass(cachedBrands, rawBrandRef);
        if (matched?.uuid) {
          brandUuid = String(matched.uuid).trim();
        }
      }
      if (!brandUuid && typeof result?.brand === "string" && result.brand.trim() && result.brand.trim() !== rawBrandRef) {
        const matchedResult = findBrandInCatalog4Pass(cachedBrands, result.brand);
        if (matchedResult?.uuid) {
          brandUuid = String(matchedResult.uuid).trim();
        }
      }
    }

    const brandLabel = rawBrandRef || brandUuid;
    const rawRecord = {
      session: sid,
      client: this.clientName || this.clientAcl?.client || this.clientId || this.connectionId,
      brand: brandLabel,
      ...(brandUuid ? { brand_uuid: brandUuid } : {}),
      tab: tabId,
      method: request.method,
      params,
      url: result?.url ?? tabRec?.browser?.currentURI?.spec ?? sessionSummary?.tabUrls?.get?.(tabId) ?? "",
      outcome,
      ms,
      errorCode,
    };
    const recorded = BrandAgentAudit.record(rawRecord);
    if (brandUuid && recorded && typeof recorded === "object" && !recorded.brand_uuid) {
      // Preserve brand_uuid on the pending queue without mutating the sanitized record in place
      // when running against an older sanitizeAuditEntry that omits brand_uuid.
      if (Array.isArray(BrandAgentAudit._pending)) {
        const pendingIdx = BrandAgentAudit._pending.lastIndexOf(recorded);
        if (pendingIdx !== -1) {
          BrandAgentAudit._pending[pendingIdx] = { ...recorded, brand_uuid: brandUuid };
        }
      }
    }
  }

  async _dispatchAuthenticated(request) {
    const { method, params } = request;
    if (!isRpcMethod(method)) {
      const error = new Error(`Unknown agent RPC method: ${method}`);
      error.rpcCode = -32601;
      error.agentCode = "method_not_found";
      throw error;
    }
    if (method === "auth") {
      this._authPending = true;
      try {
        const token = typeof params?.token === "string" ? params.token : "";
        if (
          token &&
          (this.server._requireClientTokens() || !constantTimeTokenMatch(token, this.server.authToken)) &&
          !(this.server.managementToken && this.server._managementEnabled() &&
            constantTimeTokenMatch(token, this.server.managementToken)) &&
          !BrandAgentManager.sessionForToken(token) &&
          !this.server.matchClientAclTokenSync?.(token)
        ) {
          const now = Date.now();
          if (now - (this.server._lastAclReloadMs || 0) >= 2000) {
            this.server._lastAclReloadMs = now;
            await this.server.reloadClientAcls?.();
          }
        }
        return this._authenticate(params);
      } finally {
        this._authPending = false;
      }
    }

    if (this._aclRevoked) {
      const error = new Error("Client ACL token has been revoked or rotated");
      error.rpcCode = -32001;
      error.agentCode = "invalid_token";
      throw error;
    }
    if (this.authenticated && this.authScope === "client_acl") {
      const activeAcl = this.authenticatedToken
        ? (this.server.matchClientAclTokenSync?.(this.authenticatedToken) ?? null)
        : null;
      if (!activeAcl) {
        this.invalidateClientAcl();
        const error = new Error("Client ACL token has been revoked or rotated");
        error.rpcCode = -32001;
        error.agentCode = "invalid_token";
        throw error;
      }
      if (this.clientAcl !== activeAcl) {
        this.updateClientAcl(activeAcl);
      }
    }

    let hasValidSessionTokenParam = false;
    let targetBrandAllowed = true;
    if (this.authenticated && params.session_token != null && method !== "session.attach") {
      const tokenSession = BrandAgentManager.sessionForToken(params.session_token);
      if (!tokenSession && BrandAgentManager.expiredTokenMatchesSession?.(params.session_id, params.session_token)) {
        throw sessionExpiredError();
      }
      if (!tokenSession || typeof params.session_id !== "string" || tokenSession.id !== params.session_id) {
        const error = new Error("Invalid per-session token");
        error.rpcCode = -32001;
        error.agentCode = "invalid_session_token";
        throw error;
      }
      hasValidSessionTokenParam = true;
    }

    const methodMeta = METHOD_META[method];
    const isSessionBind = method === "session.start" || method === "session.attach";
    const resolvedBindCandidates = [];
    const sessionStartSelector =
      method === "session.start" && typeof params.brand === "string" && params.brand.trim()
        ? params.brand.trim()
        : "";
    if (this.authenticated && this.authScope === "client_acl" && this.clientAcl && (methodMeta?.session || isSessionBind)) {
      const cachedCatalog = this.server._getCachedCatalogBrands();
      const catalogBrands = cachedCatalog.length ? cachedCatalog : await this.server._getCatalogBrands();
      if (methodMeta?.session) {
        const targetSid = typeof params.session_id === "string" ? params.session_id : "";
        const targetBrand = targetSid ? this._resolveSessionBrand(targetSid) : null;
        if (targetBrand) {
          targetBrandAllowed = isBrandAllowedByAclWithCatalog(this.clientAcl, targetBrand, catalogBrands);
        }
      } else if (isSessionBind) {
        if (sessionStartSelector) {
          const canonicalBrand = findBrandInCatalog4Pass(catalogBrands, sessionStartSelector);
          const serviceMatch = findBrandCatalogOrder(catalogBrands, sessionStartSelector);
          const canonicalUuidServiceMatch = canonicalBrand?.uuid
            ? findBrandCatalogOrder(catalogBrands, canonicalBrand.uuid)
            : null;
          for (const candidate of [canonicalBrand, serviceMatch, canonicalUuidServiceMatch]) {
            if (candidate && !resolvedBindCandidates.includes(candidate)) {
              resolvedBindCandidates.push(candidate);
            }
          }
        } else if (method === "session.attach" && typeof params.session_id === "string" && params.session_id.trim()) {
          const attachBrand = this._resolveSessionBrand(params.session_id);
          if (attachBrand) {
            resolvedBindCandidates.push(attachBrand);
          }
        }
        for (const candidate of resolvedBindCandidates) {
          if (!isBrandAllowedByAclWithCatalog(this.clientAcl, candidate, catalogBrands)) {
            const error = new Error(
              `Client ACL ${this.clientAcl?.client ?? "token"} is not authorized for ${method} on brand ${candidate.name || candidate.uuid || "unknown"}`,
            );
            error.rpcCode = -32001;
            error.agentCode = "unauthorized_scope";
            throw error;
          }
        }
      }
    }

    const decision = authorizeRpcCall({
      authenticated: this.authenticated,
      authScope: this.authScope,
      sessionId: this.sessionId,
      ownedSessionIds: this.boundSessionIds,
      acl: this.clientAcl,
      targetBrandAllowed,
      managementEnabled: this.server._managementEnabled(),
      method,
      params,
      methodMeta,
      hasValidSessionTokenParam,
    });
    if (!decision.ok) {
      const error = new Error(decision.message);
      error.rpcCode = decision.rpcCode ?? -32001;
      error.agentCode = decision.agentCode ?? "unauthorized";
      throw error;
    }

    if (this.authenticated && this.authScope === "client_acl") {
      if (isSessionBind && !aclHasSessionScope(this.clientAcl)) {
        const error = new Error(
          `Client ACL ${this.clientAcl?.client ?? "token"} lacks session or read scope for ${method}`,
        );
        error.rpcCode = -32001;
        error.agentCode = "unauthorized_scope";
        throw error;
      }
      if (methodMeta?.auth_tier !== "management" && methodMeta?.session) {
        const liveScopes = Array.isArray(this.clientAcl?.scopes) ? this.clientAcl.scopes : [];
        const permitsMethod =
          liveScopes.includes("session") ||
          (liveScopes.includes("read") && Boolean(methodMeta.read_only));
        if (!permitsMethod) {
          const error = new Error(
            `Client ACL ${this.clientAcl?.client ?? "token"} lacks session scope for ${method}`,
          );
          error.rpcCode = -32001;
          error.agentCode = "unauthorized_scope";
          throw error;
        }
      }
    }

    if (method === "agent.health") {
      if (decision.minimalHealth) {
        return {
          ok: true,
          version: AGENT_SERVER_VERSION,
          browser_version: String(Services.appinfo?.version || AGENT_SERVER_VERSION),
          protocol_version: AGENT_PROTOCOL_VERSION,
        };
      }
      return this.server.getHealthInfo();
    }
    if (method === "agent.info") {
      return this.server.getAgentInfo();
    }
    if (method === "audit.query") {
      if (this.authScope === "client_acl") {
        const resolveLiveAuditAcl = () => {
          if (this.closed || !this.authenticated || this._aclRevoked || this.authScope !== "client_acl") {
            const error = new Error("Client ACL token was revoked while audit.query was in flight");
            error.rpcCode = -32001;
            error.agentCode = "invalid_token";
            throw error;
          }
          if (!this.server._managementEnabled()) {
            const error = new Error("Management mode has been disabled");
            error.rpcCode = -32001;
            error.agentCode = "management_disabled";
            throw error;
          }
          const liveAcl = this.authenticatedToken
            ? (this.server.matchClientAclTokenSync?.(this.authenticatedToken) ?? null)
            : null;
          if (!liveAcl) {
            this.invalidateClientAcl();
            const error = new Error("Client ACL token was revoked while audit.query was in flight");
            error.rpcCode = -32001;
            error.agentCode = "invalid_token";
            throw error;
          }
          if (this.clientAcl !== liveAcl) {
            this.updateClientAcl(liveAcl);
          }
          const liveScopes = Array.isArray(liveAcl.scopes) ? liveAcl.scopes : [];
          if (!liveScopes.includes("management")) {
            const error = new Error(
              `Client ACL ${liveAcl.client ?? "token"} no longer holds management scope for audit.query`,
            );
            error.rpcCode = -32001;
            error.agentCode = "unauthorized_scope";
            throw error;
          }
          return liveAcl;
        };
        return this.server._queryAudit(params, this.clientAcl, { resolveLiveAcl: resolveLiveAuditAcl });
      }
      return this.server._queryAudit(params, null);
    }

    const dispatchParams = (method !== "session.attach" && params && typeof params === "object" && "session_token" in params)
      ? Object.fromEntries(Object.entries(params).filter(([k]) => k !== "session_token"))
      : params;

    const sessionRef = {
      id: typeof dispatchParams?.session_id === "string" ? dispatchParams.session_id : null,
    };
    const initialAuthScope = this.authScope;
    const startedAsClientAcl = initialAuthScope === "client_acl";
    const initialClient = String(this.clientAcl?.client ?? this.clientName ?? this.clientId ?? "");
    const denyAllAcl = Object.freeze({
      client: initialClient,
      brands: Object.freeze([]),
      scopes: Object.freeze([]),
    });
    const conn = this;
    const isReadOnlySessionCall = Boolean(methodMeta?.session && methodMeta?.read_only);
    const isNonMgmtSessionMethod = Boolean(methodMeta?.auth_tier !== "management" && methodMeta?.session);
    const isManagementMethod = methodMeta?.auth_tier === "management";
    const isManagementLive = () => {
      const enabled = typeof conn.server._managementEnabled === "function"
        ? Boolean(conn.server._managementEnabled())
        : Boolean(conn.server.managementToken);
      if (!enabled) {
        return false;
      }
      if (initialAuthScope === "management" && !conn.server.managementToken) {
        return false;
      }
      return true;
    };
    const dispatchMeta = {
      controlLane: isControlLaneMethod(method),
      connectionId: this.connectionId,
      sessionId: this.sessionId,
      ownedSessionIds: this.boundSessionIds,
      clientName: this.clientName || this.clientAcl?.client || "",
      clientId: this.clientId || this.clientAcl?.client || "",
      authScope: this.authScope,
      get clientAcl() {
        if (!startedAsClientAcl) {
          return null;
        }
        if (
          !conn.closed &&
          conn.authenticated &&
          !conn._aclRevoked &&
          conn.authScope === "client_acl" &&
          conn.clientAcl
        ) {
          const liveScopes = Array.isArray(conn.clientAcl.scopes) ? conn.clientAcl.scopes : [];
          if (isManagementMethod && !isManagementLive()) {
            return denyAllAcl;
          }
          if (isSessionBind) {
            if (!liveScopes.includes("session") && !liveScopes.includes("read")) {
              return denyAllAcl;
            }
            const currentCatalog = conn.server._getCachedCatalogBrands();
            const liveCandidates = [...resolvedBindCandidates];
            if (sessionStartSelector) {
              const liveCanonical = findBrandInCatalog4Pass(currentCatalog, sessionStartSelector);
              const liveService = findBrandCatalogOrder(currentCatalog, sessionStartSelector);
              const liveCanonicalService = liveCanonical?.uuid
                ? findBrandCatalogOrder(currentCatalog, liveCanonical.uuid)
                : null;
              for (const candidate of [liveCanonical, liveService, liveCanonicalService]) {
                if (candidate && !liveCandidates.includes(candidate)) {
                  liveCandidates.push(candidate);
                }
              }
            }
            for (const candidate of liveCandidates) {
              if (!isBrandAllowedByAclWithCatalog(conn.clientAcl, candidate, currentCatalog)) {
                return denyAllAcl;
              }
            }
          } else if (isNonMgmtSessionMethod) {
            if (!liveScopes.includes("session") && !(isReadOnlySessionCall && liveScopes.includes("read"))) {
              return denyAllAcl;
            }
          }
          return conn.clientAcl;
        }
        return denyAllAcl;
      },
      getClientAcl: () => (
        !this.closed && this.authenticated && !this._aclRevoked && this.authScope === "client_acl"
          ? this.clientAcl
          : null
      ),
      isManagementActive: () => isManagementLive(),
      isAuthActive: () => (
        !this.closed &&
        this.authenticated &&
        !this._aclRevoked &&
        (initialAuthScope !== "client_acl" || (this.authScope === "client_acl" && Boolean(this.clientAcl))) &&
        ((!isManagementMethod && initialAuthScope !== "management") || isManagementLive())
      ),
      sendEvent: event => this._sendSessionEvent(event, sessionRef),
      stillConnected: () => !this.closed && this.server.listening && this.server._enabled(),
    };
    if (isSessionBind) {
      this._inFlightSessionBinds = (this._inFlightSessionBinds || 0) + 1;
    }
    let result;
    try {
      result = await BrandAgentManager.dispatch(method, dispatchParams, dispatchMeta);
    } finally {
      if (isSessionBind) {
        this._inFlightSessionBinds = Math.max(0, (this._inFlightSessionBinds || 0) - 1);
      }
    }
    if (isSessionBind && result?.session_id) {
      const sid = String(result.session_id);
      sessionRef.id = sid;
      const fallbackBrand = this._resolveSessionBrand(sid);
      const brandUuid = String(result.brand_uuid ?? fallbackBrand?.uuid ?? "").trim();
      const brandName = String(result.brand_name ?? fallbackBrand?.name ?? "").trim();
      const brandSlug = String(result.brand_slug ?? fallbackBrand?.slug ?? "").trim();
      const sessionBrand = (brandUuid || brandName || brandSlug)
        ? { uuid: brandUuid, name: brandName, slug: brandSlug }
        : null;

      if (startedAsClientAcl) {
        const postCatalogBrands = await this.server._getCatalogBrands();
        let authRevoked =
          this.closed ||
          !this.authenticated ||
          this._aclRevoked ||
          this.authScope !== "client_acl";
        let liveAcl = null;
        if (!authRevoked) {
          liveAcl = this.authenticatedToken
            ? (this.server.matchClientAclTokenSync?.(this.authenticatedToken) ?? null)
            : null;
          if (!liveAcl) {
            this.invalidateClientAcl();
            authRevoked = true;
          } else if (this.clientAcl !== liveAcl) {
            this.updateClientAcl(liveAcl);
          }
        }
        const hasSessionScope = aclHasSessionScope(liveAcl);
        const brandStillAllowed = !authRevoked && hasSessionScope && (
          sessionBrand
            ? isBrandAllowedByAclWithCatalog(liveAcl, sessionBrand, postCatalogBrands)
            : isStandaloneWildcardAcl(liveAcl)
        );
        if (authRevoked || !brandStillAllowed) {
          this.boundSessionIds?.delete?.(sid);
          (this._boundSessionBrands ??= new Map()).delete(sid);
          if (method === "session.start") {
            try {
              if (typeof BrandAgentManager.stopSession === "function") {
                await BrandAgentManager.stopSession(sid, { keep_tabs: "none" });
              } else if (typeof BrandAgentManager.dispatch === "function") {
                await BrandAgentManager.dispatch(
                  "session.stop",
                  { session_id: sid, keep_tabs: "none" },
                  { internal: true },
                );
              }
            } catch (stopErr) {
              console.error("BrandAgentServer: failed to clean up unauthorized in-flight session", sid, stopErr);
            }
            if (BrandAgentManager._sessions?.has?.(sid)) {
              this._detachBoundSession(sid);
            }
          } else {
            this._detachBoundSession(sid);
          }
          if (authRevoked) {
            const error = new Error("Client ACL token was revoked while session request was in flight");
            error.rpcCode = -32001;
            error.agentCode = "invalid_token";
            throw error;
          }
          const error = new Error(
            `Client ACL ${liveAcl?.client ?? "token"} is no longer authorized for ${method} on brand ${brandName || brandUuid || "unknown"}`,
          );
          error.rpcCode = -32001;
          error.agentCode = "unauthorized_scope";
          throw error;
        }
      }

      (this.boundSessionIds ??= new Set()).add(sid);
      if (sessionBrand) {
        (this._boundSessionBrands ??= new Map()).set(sid, sessionBrand);
      }
    }
    return result;
  }

  _authenticate(params) {
    if (this.authenticated) {
      const error = new Error("Connection already authenticated");
      error.rpcCode = -32600;
      error.agentCode = "invalid_params";
      throw error;
    }
    const token = typeof params?.token === "string" ? params.token : "";
    let matched = false;

    if (this.server.managementToken && this.server._managementEnabled() &&
        constantTimeTokenMatch(token, this.server.managementToken)) {
      this.authenticated = true;
      this.authScope = "management";
      this.sessionId = null;
      matched = true;
    } else if (!this.server._requireClientTokens() && constantTimeTokenMatch(token, this.server.authToken)) {
      this.authenticated = true;
      this.authScope = "bootstrap";
      this.sessionId = null;
      matched = true;
    } else {
      const session = BrandAgentManager.sessionForToken(token);
      if (session) {
        this.authenticated = true;
        this.authScope = "session";
        this.sessionId = session.id;
        this.boundSessionIds.add(session.id);
        const sessionRef = { id: session.id };
        BrandAgentManager.bindConnectionToSession?.(session.id, this.connectionId, {
          sendEvent: event => this._sendSessionEvent(event, sessionRef),
        });
        matched = true;
      } else if (BrandAgentManager.isExpiredSessionToken?.(token)) {
        throw sessionExpiredError();
      } else {
        const acl = this.server.matchClientAclTokenSync?.(token) ?? null;
        if (acl) {
          this.authenticated = true;
          this.authScope = "client_acl";
          this.clientAcl = acl;
          this.authenticatedToken = token;
          this._aclRevoked = false;
          this.sessionId = null;
          matched = true;
        }
      }
    }

    if (!matched) {
      const error = new Error("Invalid agent authentication token");
      error.rpcCode = -32001;
      error.agentCode = "invalid_token";
      throw error;
    }

    this._clearAuthTimer();
    this.clientName = String(params?.client_name ?? this.clientAcl?.client ?? "");
    this.clientId = String(params?.client_id ?? this.clientAcl?.client ?? "");
    return {
      ok: true,
      scope: this.authScope,
      server_version: AGENT_PROTOCOL_VERSION,
      capabilities: [...AGENT_CAPABILITIES],
    };
  }

  _sendProtocolError(id, code, message) {
    this.send(makeRpcErrorResponse(id, code, message));
  }

  send(payload) {
    if (this.closed) {
      return;
    }
    const bytes = encoder.encode(JSON.stringify(payload) + "\n");
    if (this.outputBytes + bytes.length > MAX_OUTPUT_QUEUE_BYTES) {
      this.close();
      return;
    }
    this.outputQueue.push(bytes);
    this.outputBytes += bytes.length;
    this._pumpOutput();
  }

  _pumpOutput() {
    if (this.closed || this.writing || this.waitingForWritable) {
      return;
    }
    this.writing = true;
    try {
      while (this.outputQueue.length) {
        const bytes = this.outputQueue[0];
        const remaining = bytes.length - this.outputOffset;
        if (remaining <= 0) {
          this.outputBytes -= bytes.length;
          this.outputQueue.shift();
          this.outputOffset = 0;
          continue;
        }
        const text = binaryString(bytes, this.outputOffset, Math.min(READ_CHUNK_BYTES, remaining));
        let written = 0;
        try {
          written = Number(this.output.write(text, text.length));
        } catch (ex) {
          if (ex.result !== Cr.NS_BASE_STREAM_WOULD_BLOCK) {
            this.close();
            return;
          }
        }
        if (written <= 0) {
          this.waitingForWritable = true;
          this.output.asyncWait(this.outputCallback, 0, 1, Services.tm.mainThread);
          return;
        }
        this.outputOffset += written;
      }
    } finally {
      this.writing = false;
    }
  }

  _resolveSessionBrand(sessionId, event = null) {
    const sid = String(sessionId ?? event?.session_id ?? "");
    const summary = sid
      ? (BrandAgentManager.getSessionSummary?.(sid) ?? BrandAgentManager._sessions?.get?.(sid) ?? null)
      : null;
    const cached = sid ? ((this._boundSessionBrands ??= new Map()).get(sid) ?? null) : null;
    let uuid = String(summary?.brandUuid ?? summary?.brand_uuid ?? cached?.uuid ?? event?.brand_uuid ?? "").trim();
    let name = String(summary?.brandName ?? summary?.brand_name ?? cached?.name ?? event?.brand_name ?? "").trim();
    let slug = String(summary?.brandSlug ?? summary?.brand_slug ?? cached?.slug ?? event?.brand_slug ?? "").trim();

    const catalog = this.server._getCatalog();
    if (catalog) {
      let catalogBrand = null;
      if (uuid && typeof catalog.getCachedBrand === "function") {
        catalogBrand = catalog.getCachedBrand(uuid) ?? null;
      }
      if (!catalogBrand && typeof catalog.getCachedBrands === "function") {
        const all = catalog.getCachedBrands() ?? [];
        const lowerUuid = uuid.toLowerCase();
        const lowerName = name.toLowerCase();
        const lowerSlug = slug.toLowerCase();
        catalogBrand =
          (lowerUuid
            ? all.find(b => String(b?.uuid ?? "").trim().toLowerCase() === lowerUuid)
            : null) ??
          (lowerName
            ? all.find(b => String(b?.name ?? "").trim().toLowerCase() === lowerName)
            : null) ??
          (lowerSlug
            ? all.find(b => String(b?.slug ?? "").trim().toLowerCase() === lowerSlug)
            : null) ??
          null;
      }
      if (catalogBrand) {
        uuid = uuid || String(catalogBrand.uuid ?? "").trim();
        name = name || String(catalogBrand.name ?? "").trim();
        slug = slug || String(catalogBrand.slug ?? "").trim();
      }
    }
    if (!uuid && !name && !slug) {
      return null;
    }
    return { uuid, name, slug };
  }

  _isSessionAuthorizedForAcl(sessionId, event = null, { allowInFlightBind = false } = {}) {
    if (this.closed || !this.authenticated || this._aclRevoked) {
      return false;
    }
    if (this.authScope !== "client_acl") {
      return true;
    }
    const acl = this.clientAcl;
    if (!acl) {
      return false;
    }
    if (!aclHasSessionScope(acl)) {
      return false;
    }
    const sid = String(sessionId ?? event?.session_id ?? "");
    if (sid && !this.boundSessionIds.has(sid) && !allowInFlightBind) {
      return false;
    }
    const brand = this._resolveSessionBrand(sid, event);
    if (!brand) {
      return isStandaloneWildcardAcl(acl);
    }
    return isBrandAllowedByAclWithCatalog(acl, brand, this.server._getCachedCatalogBrands());
  }

  _detachBoundSession(sessionId) {
    const sid = String(sessionId ?? "");
    if (!sid) {
      return;
    }
    this.boundSessionIds?.delete?.(sid);
    (this._boundSessionBrands ??= new Map()).delete(sid);
    const session = BrandAgentManager._sessions?.get?.(sid) ?? null;
    if (session && session.connectionId === this.connectionId) {
      if (typeof BrandAgentManager.onConnectionClosed === "function") {
        const syntheticId = `__acl_detach_${this.connectionId}_${sid}`;
        session.connectionId = syntheticId;
        try {
          BrandAgentManager.onConnectionClosed(syntheticId);
        } catch (ex) {
          console.error("BrandAgentServer: ACL session detach callback failed", ex);
        }
        if (session.connectionId === syntheticId) {
          if (typeof session._unbindEventListener === "function") {
            try {
              session._unbindEventListener();
            } catch {}
            session._unbindEventListener = null;
          }
          session.connectionId = null;
        }
      } else {
        if (typeof session._unbindEventListener === "function") {
          try {
            session._unbindEventListener();
          } catch {}
          session._unbindEventListener = null;
        }
        session.connectionId = null;
      }
    }
  }

  updateClientAcl(updatedAcl) {
    this.clientAcl = updatedAcl;
    const permitsSessionAccess = aclHasSessionScope(updatedAcl);

    const sessionIds = new Set(this.boundSessionIds ?? []);
    for (const sess of BrandAgentManager._sessions?.values?.() ?? []) {
      if (sess?.id && sess.connectionId === this.connectionId) {
        sessionIds.add(String(sess.id));
      }
    }

    const catalogBrands = this.server._getCachedCatalogBrands();
    for (const sid of sessionIds) {
      if (!permitsSessionAccess) {
        this._detachBoundSession(sid);
        continue;
      }
      const brand = this._resolveSessionBrand(sid);
      const allowed = brand
        ? isBrandAllowedByAclWithCatalog(updatedAcl, brand, catalogBrands)
        : isStandaloneWildcardAcl(updatedAcl);
      if (!allowed) {
        this._detachBoundSession(sid);
      }
    }
  }

  _sendSessionEvent(event, sessionRef = null) {
    if (this.closed || !this.authenticated || this._aclRevoked) {
      return;
    }
    if (this.authScope === "client_acl") {
      const activeAcl = this.authenticatedToken
        ? (this.server.matchClientAclTokenSync?.(this.authenticatedToken) ?? null)
        : null;
      if (!activeAcl) {
        this.invalidateClientAcl();
        return;
      }
      if (this.clientAcl !== activeAcl) {
        this.updateClientAcl(activeAcl);
      }
      const sid = String(event?.session_id ?? sessionRef?.id ?? "");
      if (!this._isSessionAuthorizedForAcl(sid, event, { allowInFlightBind: (this._inFlightSessionBinds || 0) > 0 })) {
        if (sid) {
          this._detachBoundSession(sid);
        }
        return;
      }
    }
    this.send({ jsonrpc: "2.0", method: "agent.event", params: event });
  }

  invalidateClientAcl() {
    this.authenticated = false;
    this.authScope = null;
    this.clientAcl = null;
    this.authenticatedToken = null;
    this._aclRevoked = true;
    this.boundSessionIds?.clear?.();
    (this._boundSessionBrands ??= new Map()).clear();
    if (this.closed) {
      try {
        BrandAgentManager.onConnectionClosed?.(this.connectionId);
      } catch (ex) {
        console.error("BrandAgentServer: connection close callback failed", ex);
      }
    } else {
      this.close();
    }
  }

  close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.authenticatedToken = null;
    this._clearAuthTimer();
    try {
      this.input?.close();
    } catch (ex) {}
    try {
      this.output?.close();
    } catch (ex) {}
    try {
      this.transport.close(Cr.NS_BINDING_ABORTED);
    } catch (ex) {}
    this.server._clients.delete(this);
    try {
      BrandAgentManager.onConnectionClosed?.(this.connectionId);
    } catch (ex) {
      console.error("BrandAgentServer: connection close callback failed", ex);
    }
  }
}

export const BrandAgentServer = {
  MAX_CLIENTS,
  _initialized: false,
  _quitting: false,
  _pendingUnlinks: new Set(),
  _listening: null,
  _syncPromise: Promise.resolve(),
  _clients: new Set(),
  _socketFile: null,
  _discoveryFile: null,
  _managementTokenFile: null,
  _clientAcls: [],
  _aclReloadChain: Promise.resolve(),
  _catalog: null,
  _startedAt: 0,
  _lastError: "",
  authToken: "",
  managementToken: "",

  init() {
    if (!this._initialized) {
      this._initialized = true;
      this._quitting = false;
      Services.prefs.addObserver(ENABLED_PREF, this);
      Services.prefs.addObserver(MANAGEMENT_PREF, this);
      Services.prefs.addObserver(REQUIRE_CLIENT_TOKENS_PREF, this);
      for (const topic of SHUTDOWN_TOPICS) {
        Services.obs.addObserver(this, topic);
      }
      this._enqueueSync();
    }
    return this._syncPromise;
  },

  shutdown() {
    if (!this._initialized) {
      return this._syncPromise;
    }
    this._initialized = false;
    this._quitting = true;
    this._captureRuntimeFiles();
    this._unlinkRuntimeFilesSync(this._pendingUnlinks);
    try {
      Services.prefs.removeObserver(ENABLED_PREF, this);
      Services.prefs.removeObserver(MANAGEMENT_PREF, this);
      Services.prefs.removeObserver(REQUIRE_CLIENT_TOKENS_PREF, this);
    } catch (ex) {}
    for (const topic of SHUTDOWN_TOPICS) {
      try {
        Services.obs.removeObserver(this, topic);
      } catch {}
    }
    this._syncPromise = this._syncPromise.then(async () => {
      await this._stop();
      await BrandAgentAudit.shutdown();
    }).catch((ex) => {
      console.error("BrandAgentServer: shutdown failed", ex);
    });
    return this._syncPromise;
  },

  QueryInterface: ChromeUtils.generateQI(["nsIObserver", "nsIServerSocketListener"]),

  observe(subject, topic, data) {
    if (topic === "quit-application" || topic === "xpcom-shutdown") {
      this._quitting = true;
      // IOUtils or the serialized listener queue may no longer make progress.
      this._captureRuntimeFiles();
      this._unlinkRuntimeFilesSync(this._pendingUnlinks);
      return;
    }
    if (topic === "quit-application-granted") {
      this._quitting = true;
      this._syncPromise = this._syncPromise
        .then(() => this._stop())
        .catch(() => {});
      return;
    }
    if (data === ENABLED_PREF || data === MANAGEMENT_PREF || data === REQUIRE_CLIENT_TOKENS_PREF || topic === "nsPref:changed") {
      this._enqueueSync();
    }
  },

  _enabled() {
    return (
      Services.env.get(ENABLE_ENV) == "1" ||
      Services.env.get(LEGACY_ENABLE_ENV) == "1" ||
      Services.prefs.getBoolPref(ENABLED_PREF, false)
    );
  },

  _managementEnabled() {
    try {
      return (
        Services.env?.get?.(MANAGEMENT_ENV) == "1" ||
        Services.prefs?.getBoolPref?.(MANAGEMENT_PREF, false) === true
      );
    } catch {
      return false;
    }
  },

  _requireClientTokens() {
    try {
      return (
        Services.env?.get?.(REQUIRE_CLIENT_TOKENS_ENV) == "1" ||
        Services.prefs?.getBoolPref?.(REQUIRE_CLIENT_TOKENS_PREF, false) === true
      );
    } catch {
      return false;
    }
  },

  _configuredSocketDir() {
    const envDir = Services.env.get(SOCKET_DIR_ENV) || "";
    if (envDir) {
      return envDir;
    }
    try {
      return Services.prefs.getStringPref(SOCKET_DIR_PREF, "") || "";
    } catch {
      return "";
    }
  },

  _instanceName() {
    const envName = Services.env.get(INSTANCE_ENV) || "";
    if (envName) {
      return envName;
    }
    try {
      const prefName = Services.prefs.getStringPref(INSTANCE_NAME_PREF, "") || "";
      if (prefName) {
        return prefName;
      }
    } catch {}
    return PathUtils.filename(PathUtils.profileDir) ?? "default";
  },

  getAgentInfo() {
    const version = String(Services.appinfo?.version || AGENT_SERVER_VERSION);
    return {
      browser_version: version,
      server_version: AGENT_SERVER_VERSION,
      protocol_version: AGENT_PROTOCOL_VERSION,
      instance_name: this._instanceName(),
      profile_path: PathUtils.profileDir,
      pid: numberOrZero(Services.appinfo?.processID),
      management_enabled: this._managementEnabled(),
      require_client_tokens: this._requireClientTokens(),
      capabilities: [...AGENT_CAPABILITIES],
    };
  },

  getHealthInfo() {
    const summary = BrandAgentManager.getHealthSummary?.() ?? null;
    const sessions = summary?.sessions ?? summary?.active_sessions ?? (BrandAgentManager._sessions ? BrandAgentManager._sessions.size : 0);
    const tabs = summary?.tabs ?? (BrandAgentManager._tabsById ? BrandAgentManager._tabsById.size : 0);
    let memoryBytes = 0;
    try {
      const memMgr = Cc?.["@mozilla.org/memory-reporter-manager;1"]?.getService?.(Ci.nsIMemoryReporterManager);
      memoryBytes = numberOrZero(memMgr?.resident ?? memMgr?.residentFast ?? 0);
    } catch {}
    let contentProcesses = 0;
    try {
      contentProcesses = Math.max(0, numberOrZero(Services.ppmm?.childCount) - 1);
    } catch {}
    const version = String(Services.appinfo?.version || AGENT_SERVER_VERSION);
    return {
      ok: Boolean(this._listening),
      version: AGENT_SERVER_VERSION,
      browser_version: version,
      protocol_version: AGENT_PROTOCOL_VERSION,
      uptime_ms: this._startedAt ? Math.max(0, Date.now() - this._startedAt) : 0,
      sessions,
      tabs,
      memory_bytes: memoryBytes,
      content_processes: contentProcesses,
      last_error: this._lastError || "",
    };
  },

  matchClientAclTokenSync(suppliedToken) {
    if (!suppliedToken || suppliedToken.length < 16) {
      return null;
    }
    for (const acl of this._clientAcls) {
      if (constantTimeTokenMatch(suppliedToken, acl.token)) {
        return acl;
      }
    }
    return null;
  },

  _getCatalog() {
    return this._catalog ?? lazy.BrandCatalog ?? null;
  },

  _getCachedCatalogBrands() {
    const catalog = this._getCatalog();
    if (!catalog) {
      return [];
    }
    try {
      const cached = catalog.getCachedBrands?.();
      if (Array.isArray(cached)) {
        return cached;
      }
    } catch {}
    return [];
  },

  async _getCatalogBrands() {
    const catalog = this._getCatalog();
    if (!catalog) {
      return [];
    }
    try {
      if (typeof catalog.init === "function") {
        await catalog.init();
      }
      if (typeof catalog.listBrands === "function") {
        const listed = await catalog.listBrands();
        if (Array.isArray(listed)) {
          return listed;
        }
      }
    } catch {}
    try {
      const cached = catalog.getCachedBrands?.();
      if (Array.isArray(cached)) {
        return cached;
      }
    } catch {}
    return [];
  },

  _brandAuditIdentifiers(brand) {
    const ids = [];
    const add = value => {
      const str = String(value ?? "").trim();
      if (str && !ids.some(existing => existing.toLowerCase() === str.toLowerCase())) {
        ids.push(str);
      }
    };
    add(brand?.uuid);
    add(brand?.name);
    add(brand?.slug);
    add(safeNormalizedBrandSlug(brand?.name));
    return ids;
  },

  _buildAuditFilter(catalogBrands, clientAcl, requestedBrand) {
    const isRestrictedAcl = Boolean(clientAcl && !isStandaloneWildcardAcl(clientAcl));
    if (!isRestrictedAcl && !requestedBrand) {
      return {
        empty: false,
        matchesEntry: entry => Boolean(entry && typeof entry === "object"),
      };
    }

    const allowedUuids = new Set();
    const allowedLegacyNames = new Set();
    const addLegacyAlias = (targetSet, value) => {
      const clean = String(value ?? "").trim().toLowerCase();
      if (clean && clean !== "*") {
        targetSet.add(clean);
      }
    };

    if (isRestrictedAcl) {
      const rawAclBrands = Array.isArray(clientAcl.brands) ? clientAcl.brands : [];
      const allowedCatalogBrands = new Set();
      for (const rawIdent of rawAclBrands) {
        const clean = String(rawIdent ?? "").trim();
        if (!clean || clean === "*") {
          continue;
        }
        const cleanLower = clean.toLowerCase();
        // Exact UUID precedence: if a catalog brand has this exact UUID, never match
        // another brand whose display name or slug collides with that UUID string.
        const exactUuidMatches = catalogBrands.filter(
          brand => String(brand?.uuid ?? "").trim().toLowerCase() === cleanLower,
        );
        const matchingCatalog = exactUuidMatches.length > 0
          ? exactUuidMatches
          : catalogBrands.filter(brand =>
              this._brandAuditIdentifiers(brand).some(id => id.toLowerCase() === cleanLower),
            );
        if (matchingCatalog.length > 0) {
          for (const brand of matchingCatalog) {
            allowedCatalogBrands.add(brand);
            if (brand?.uuid) {
              allowedUuids.add(String(brand.uuid).trim().toLowerCase());
            }
            for (const alias of this._brandAuditIdentifiers(brand)) {
              addLegacyAlias(allowedLegacyNames, alias);
            }
          }
        } else {
          // Retain unresolved/deleted brand identifiers (never '*').
          allowedUuids.add(cleanLower);
          addLegacyAlias(allowedLegacyNames, cleanLower);
        }
      }
      // Exclude any legacy alias that also belongs to an unauthorized catalog brand
      // so ambiguous legacy audit records without brand_uuid fail closed.
      const forbiddenLegacyAliases = new Set();
      for (const brand of catalogBrands) {
        const brandUuidLower = String(brand?.uuid ?? "").trim().toLowerCase();
        if (allowedCatalogBrands.has(brand) || (brandUuidLower && allowedUuids.has(brandUuidLower))) {
          continue;
        }
        for (const alias of this._brandAuditIdentifiers(brand)) {
          addLegacyAlias(forbiddenLegacyAliases, alias);
        }
      }
      for (const colliding of forbiddenLegacyAliases) {
        allowedLegacyNames.delete(colliding);
      }
      if (!allowedUuids.size && !allowedLegacyNames.size) {
        return { empty: true, matchesEntry: () => false };
      }
    }

    let reqUuids = null;
    let reqLegacyNames = null;
    if (requestedBrand) {
      const reqLower = requestedBrand.toLowerCase();
      const matchedBrand = findBrandInCatalog4Pass(catalogBrands, requestedBrand);

      if (matchedBrand) {
        if (isRestrictedAcl) {
          const matchedUuid = String(matchedBrand.uuid ?? "").trim().toLowerCase();
          const permitted = matchedUuid
            ? allowedUuids.has(matchedUuid)
            : isBrandAllowedByAclWithCatalog(clientAcl, matchedBrand, catalogBrands);
          if (!permitted) {
            return { empty: true, matchesEntry: () => false };
          }
        }
        reqUuids = new Set();
        reqLegacyNames = new Set();
        if (matchedBrand.uuid) {
          reqUuids.add(String(matchedBrand.uuid).trim().toLowerCase());
        }
        for (const alias of this._brandAuditIdentifiers(matchedBrand)) {
          addLegacyAlias(reqLegacyNames, alias);
        }
        addLegacyAlias(reqLegacyNames, requestedBrand);
      } else {
        if (isRestrictedAcl && (reqLower === "*" || (!allowedUuids.has(reqLower) && !allowedLegacyNames.has(reqLower)))) {
          return { empty: true, matchesEntry: () => false };
        }
        reqUuids = new Set(reqLower === "*" ? [] : [reqLower]);
        reqLegacyNames = new Set();
        addLegacyAlias(reqLegacyNames, requestedBrand);
      }
    }

    const matchesEntry = entry => {
      if (!entry || typeof entry !== "object") {
        return false;
      }
      const entryUuid = String(entry.brand_uuid ?? "").trim().toLowerCase();
      if (entryUuid) {
        // Strict canonical UUID precedence: never fall back to mutable entry.brand when brand_uuid is present.
        if (isRestrictedAcl && !allowedUuids.has(entryUuid)) {
          return false;
        }
        if (reqUuids && !reqUuids.has(entryUuid)) {
          return false;
        }
        return true;
      }
      // Legacy fallback only for entries recorded without brand_uuid.
      const entryBrand = String(entry.brand ?? "").trim().toLowerCase();
      if (!entryBrand) {
        return false;
      }
      if (isRestrictedAcl && !allowedLegacyNames.has(entryBrand)) {
        return false;
      }
      if (reqLegacyNames && !reqLegacyNames.has(entryBrand)) {
        return false;
      }
      return true;
    };

    return { empty: false, matchesEntry };
  },

  async _queryAudit(params, clientAcl = null, { resolveLiveAcl = null } = {}) {
    const safeParams = params && typeof params === "object" ? params : {};
    let currentAcl = typeof resolveLiveAcl === "function" ? resolveLiveAcl() : clientAcl;
    const isRestrictedAcl = Boolean(currentAcl && !isStandaloneWildcardAcl(currentAcl));
    const requestedBrand = String(safeParams.brand ?? "").trim();

    if (typeof resolveLiveAcl !== "function" && !isRestrictedAcl && !requestedBrand) {
      return BrandAgentAudit.query(safeParams);
    }

    const catalogBrands = await this._getCatalogBrands();
    if (typeof resolveLiveAcl === "function") {
      currentAcl = resolveLiveAcl();
    }

    let filter = this._buildAuditFilter(catalogBrands, currentAcl, requestedBrand);
    if (filter.empty) {
      return { entries: [], total: 0, truncated: false };
    }

    const cap = Math.max(1, Math.min(1000, Number(safeParams.limit) || 100));
    const offset = Math.max(0, Math.floor(Number(safeParams.cursor) || 0));
    const needed = offset + cap + 1;
    const baseQuery = {
      ...(safeParams.since !== undefined ? { since: safeParams.since } : {}),
      ...(safeParams.client !== undefined ? { client: safeParams.client } : {}),
      ...(safeParams.method !== undefined ? { method: safeParams.method } : {}),
      ...(safeParams.session_id !== undefined ? { session_id: safeParams.session_id } : {}),
      brand: "",
      allowedBrands: null,
    };

    const filteredNewestFirst = [];
    const syncLiveAuditFilter = () => {
      if (typeof resolveLiveAcl !== "function") {
        return true;
      }
      const liveAcl = resolveLiveAcl();
      if (liveAcl !== currentAcl) {
        currentAcl = liveAcl;
        filter = this._buildAuditFilter(catalogBrands, currentAcl, requestedBrand);
        if (filter.empty) {
          filteredNewestFirst.length = 0;
          return false;
        }
        for (let j = filteredNewestFirst.length - 1; j >= 0; j--) {
          if (!filter.matchesEntry(filteredNewestFirst[j])) {
            filteredNewestFirst.splice(j, 1);
          }
        }
      }
      return true;
    };

    let rawCursor = 0;
    const batchSize = 1000;
    while (filteredNewestFirst.length < needed) {
      const res = await BrandAgentAudit.query({
        ...baseQuery,
        limit: batchSize,
        cursor: rawCursor,
      });
      if (!syncLiveAuditFilter()) {
        return { entries: [], total: 0, truncated: false };
      }
      const batch = Array.isArray(res?.entries) ? res.entries : [];
      for (let i = batch.length - 1; i >= 0 && filteredNewestFirst.length < needed; i--) {
        if (filter.matchesEntry(batch[i])) {
          filteredNewestFirst.push(batch[i]);
        }
      }
      if (!res?.truncated || !batch.length || res.next_cursor == null || res.next_cursor <= rawCursor) {
        break;
      }
      rawCursor = res.next_cursor;
    }

    if (!syncLiveAuditFilter()) {
      return { entries: [], total: 0, truncated: false };
    }

    const truncated = filteredNewestFirst.length > offset + cap;
    const page = filteredNewestFirst.slice(offset, offset + cap);
    page.reverse();
    return {
      entries: page,
      total: page.length,
      truncated,
      ...(truncated ? { next_cursor: offset + page.length } : {}),
    };
  },

  _reconcileClientAclConnections() {
    for (const client of Array.from(this._clients)) {
      if (client.authScope !== "client_acl") {
        continue;
      }
      const matchedAcl = client.authenticatedToken
        ? this.matchClientAclTokenSync(client.authenticatedToken)
        : null;
      if (!matchedAcl) {
        client.invalidateClientAcl();
      } else {
        client.updateClientAcl(matchedAcl);
      }
    }
  },

  reloadClientAcls() {
    const next = (this._aclReloadChain ?? Promise.resolve())
      .catch(() => {})
      .then(() => this._reloadClientAclsSerial());
    this._aclReloadChain = next;
    return next;
  },

  async _reloadClientAclsSerial() {
    const loaded = [];
    try {
      if (typeof PathUtils === "undefined" || !PathUtils?.profileDir) {
        return loaded;
      }
      const dir = PathUtils.join(PathUtils.profileDir, CLIENT_TOKENS_DIRNAME);
      let children;
      try {
        const dirFile = new FileUtils.File(dir);
        if (typeof dirFile.isSymlink === "function" && dirFile.isSymlink()) {
          return loaded;
        }
        const dirStat = await IOUtils.stat(dir);
        if (
          !dirStat ||
          dirStat.type !== "directory" ||
          dirStat.isSymlink === true ||
          (dirStat.permissions & 0o077) !== 0
        ) {
          return loaded;
        }
        children = await IOUtils.getChildren(dir);
      } catch {
        return loaded;
      }
      for (const filePath of children) {
        const isJson = filePath.endsWith(".json");
        const isToken = filePath.endsWith(".token");
        if (!isJson && !isToken) {
          continue;
        }
        try {
          const entryFile = new FileUtils.File(filePath);
          if (typeof entryFile.isSymlink === "function" && entryFile.isSymlink()) {
            continue;
          }
          const st = await IOUtils.stat(filePath);
          if (st.type !== "regular" || st.isSymlink === true || (st.permissions & 0o077) !== 0 || st.size > 32768) {
            continue;
          }
          const fallbackName = PathUtils.filename(filePath).replace(/\.(?:json|token)$/u, "");
          let raw;
          if (isJson) {
            raw = await IOUtils.readJSON(filePath);
          } else {
            const text = (await IOUtils.readUTF8(filePath)).trim();
            if (!text) {
              continue;
            }
            if (text.startsWith("{")) {
              raw = JSON.parse(text);
            } else {
              raw = { client: fallbackName, token: text, brands: ["*"], scopes: ["session"] };
            }
          }
          const acl = parseClientAclDocument(raw, fallbackName);
          if (acl) {
            loaded.push(acl);
          } else {
            console.error(`BrandAgentServer: ignoring invalid client ACL file ${filePath}`);
          }
        } catch (ex) {
          // Fail closed on corrupt ACL files (#16).
          console.error(`BrandAgentServer: failed to parse client ACL ${filePath}`, ex);
        }
      }
      return loaded;
    } finally {
      this._clientAcls = loaded;
      this._reconcileClientAclConnections();
    }
  },

  async matchClientAclToken(suppliedToken) {
    const cached = this.matchClientAclTokenSync(suppliedToken);
    if (cached) {
      return cached;
    }
    await this.reloadClientAcls();
    return this.matchClientAclTokenSync(suppliedToken);
  },

  _enqueueSync() {
    this._syncPromise = this._syncPromise.then(async () => {
      if (!this._initialized || this._quitting) {
        return;
      }
      if (this._enabled()) {
        if (this._listening) {
          await this._syncManagementToken();
          if (this._lastLayout && this._startedAtIso) {
            await this._publishDiscovery(this._lastLayout, this._startedAtIso, this._lastEndpoint ?? null);
          }
        } else {
          await this._start();
        }
      } else {
        await this._stop();
      }
    }).catch((ex) => {
      console.error("BrandAgentServer: listener synchronization failed", ex);
    });
    return this._syncPromise;
  },

  get listening() {
    return !!this._listening;
  },

  get discoveryPath() {
    return this._discoveryFile;
  },

  get socketPath() {
    return this._socketFile;
  },

  get managementTokenPath() {
    return this._managementTokenFile;
  },

  _profileHash() {
    return sha256Hex(encoder.encode(PathUtils.profileDir));
  },

  async _resolveUidAndGid() {
    // Pure in-process UID/GID lookup (zero Subprocess spawns, #56).
    if (Services.appinfo.OS === "Linux") {
      try {
        const status = await IOUtils.readUTF8("/proc/self/status");
        const uidMatch = /^Uid:\s+\d+\s+(\d+)/mu.exec(status);
        const gidMatch = /^Gid:\s+\d+\s+(\d+)/mu.exec(status);
        if (uidMatch) {
          const uid = Number(uidMatch[1]);
          const gid = gidMatch ? Number(gidMatch[1]) : null;
          if (Number.isSafeInteger(uid)) {
            return { uid, gid: Number.isSafeInteger(gid) ? gid : null };
          }
        }
      } catch {}
    }
    // Native POSIX fallback (macOS/BSD) via Gecko js-ctypes without spawning `id`.
    try {
      const mod = ChromeUtils?.importESModule?.("resource://gre/modules/ctypes.sys.mjs");
      const ctypes = mod?.ctypes;
      if (ctypes) {
        const libName = Services.appinfo.OS === "Darwin" ? "libSystem.B.dylib" : "libc.so.6";
        const libc = ctypes.open(libName);
        try {
          const geteuid = libc.declare("geteuid", ctypes.default_abi, ctypes.uint32_t);
          const getegid = libc.declare("getegid", ctypes.default_abi, ctypes.uint32_t);
          const uid = Number(geteuid());
          const gid = Number(getegid());
          if (Number.isSafeInteger(uid)) {
            return { uid, gid: Number.isSafeInteger(gid) ? gid : null };
          }
        } finally {
          libc.close();
        }
      }
    } catch {}
    const envUid = Number(Services.env?.get?.("UID") ?? "");
    if (Number.isSafeInteger(envUid) && envUid >= 0 && String(Services.env?.get?.("UID") ?? "").trim() !== "") {
      return { uid: envUid, gid: null };
    }
    // Deterministic non-empty fallback when neither /proc nor ctypes is available (e.g. unit mocks).
    return { uid: 0, gid: null };
  },

  async _resolveUid() {
    const { uid } = await this._resolveUidAndGid();
    return uid;
  },

  async _verifyDirectory(path, uid, privateOnly, gid = null) {
    const file = new FileUtils.File(path);
    const isSymlink = typeof file.isSymlink === "function" && file.isSymlink();
    const isDir = typeof file.isDirectory === "function" ? file.isDirectory() : true;
    if (isSymlink || !isDir) {
      throw new Error(`Unsafe agent socket directory: ${path}`);
    }
    const stat = await IOUtils.stat(path);
    if (!stat || stat.type !== "directory") {
      throw new Error(`Unsafe agent socket directory: ${path}`);
    }
    const mode = Number(stat.permissions);
    if (!Number.isFinite(mode)) {
      throw new Error(`Invalid agent socket directory mode: ${path}`);
    }
    if (privateOnly) {
      if ((mode & 0o7777) !== 0o700) {
        throw new Error(`Unsafe agent socket directory: ${path}`);
      }
      // Kernel chmod(0o700) proves effective UID owns the private socket directory without spawning `stat`.
      try {
        await IOUtils.setPermissions(path, 0o700);
      } catch {
        throw new Error(`Unsafe agent socket directory: ${path}`);
      }
      return;
    }
    // Parent directories must not be world-writable unless sticky (e.g. /tmp, /private/tmp).
    // Note: Gecko's IOUtils.stat().permissions masks st_mode to low 9 bits (0o777), stripping
    // the sticky bit (0o1000) on POSIX, so canonical system sticky temp roots are recognized explicitly.
    const KNOWN_STICKY_TEMP_DIRS = new Set(["/tmp", "/var/tmp", "/private/tmp"]);
    const worldWritable = Boolean(mode & 0o002);
    const sticky = Boolean(mode & 0o1000) || (KNOWN_STICKY_TEMP_DIRS.has(path) && (mode & 0o777) === 0o777);
    if (worldWritable && !sticky) {
      throw new Error(`Unsafe agent socket directory: ${path}`);
    }
    // Reject non-sticky group-writable dirs unless group is private/same-owner (checked via permissions).
    if (Boolean(mode & 0o020) && !sticky && gid === null && (mode & 0o007) !== 0) {
      throw new Error(`Unsafe agent socket directory: ${path}`);
    }
  },

  async _ensurePrivateDirectory(layout, gid = null) {
    const { directory, uid } = layout;
    const components = directory.slice(1).split("/");
    let current = "";
    for (let i = 0; i < components.length - 1; i++) {
      const component = components[i];
      if (!component || component === "." || component === "..") {
        throw new Error("Invalid runtime directory");
      }
      current += "/" + component;
      const exists = await IOUtils.exists(current);
      if (!exists) {
        // Create missing private intermediate user dirs (e.g. ~/.local/state/stratacat).
        await IOUtils.makeDirectory(current, { permissions: 0o700, createAncestors: false });
      }
      await this._verifyDirectory(current, uid, false, gid);
    }
    await IOUtils.makeDirectory(directory, { permissions: 0o700, createAncestors: false });
    await this._verifyDirectory(directory, uid, true, gid);
  },

  async _probeUnixSocketAlive(socketPath) {
    try {
      const sts = Cc?.["@mozilla.org/network/socket-transport-service;1"]?.getService?.(Ci.nsISocketTransportService);
      if (!sts || typeof sts.createUnixDomainTransport !== "function") {
        return null;
      }
      const sockFile = new FileUtils.File(socketPath);
      if (typeof sockFile.exists === "function" && !sockFile.exists()) {
        return false;
      }
      const transport = sts.createUnixDomainTransport(sockFile);
      transport.setTimeout(Ci.nsISocketTransport.TIMEOUT_CONNECT, 1);
      return await new Promise(resolve => {
        let settled = false;
        const finish = alive => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try { transport.close(Cr.NS_BINDING_ABORTED); } catch {}
          resolve(alive);
        };
        const timer = setTimeout(() => finish(true), 250);
        try {
          const out = transport.openOutputStream(Ci.nsITransport.OPEN_UNBUFFERED, 0, 0);
          out.asyncWait({
            onOutputStreamReady(stream) {
              try {
                // Force connection completion check via zero-byte/status probe.
                stream.write("", 0);
                finish(true);
              } catch {
                finish(false);
              }
            },
          }, 0, 0, Services.tm?.mainThread);
        } catch {
          finish(false);
        }
      });
    } catch {
      return null;
    }
  },

  async _isPidAlive(pid) {
    const numeric = numberOrZero(pid);
    if (numeric <= 0) {
      return false;
    }
    if (numeric === numberOrZero(Services.appinfo?.processID)) {
      return true;
    }
    if (Services.appinfo.OS === "Linux") {
      try {
        return await IOUtils.exists(`/proc/${numeric}`);
      } catch {
        return false;
      }
    }
    // On non-Linux POSIX without /proc, rely on active socket probe in _sweepStaleFiles (no Subprocess).
    return null;
  },

  async _sweepStaleFiles(directory, ownPid) {
    let children;
    try {
      children = await IOUtils.getChildren(directory);
    } catch {
      return;
    }
    const stems = new Map();
    for (const filePath of children) {
      const name = PathUtils.filename(filePath);
      const match = /^([a-z0-9]{8})-(\d+)\.(json|sock)$/u.exec(name);
      if (!match) {
        continue;
      }
      const filePid = Number(match[2]);
      if (filePid === ownPid) {
        continue;
      }
      const stem = `${match[1]}-${match[2]}`;
      if (!stems.has(stem)) {
        stems.set(stem, { pid: filePid, hasSock: false, hasJson: false });
      }
      if (match[3] === "sock") stems.get(stem).hasSock = true;
      if (match[3] === "json") stems.get(stem).hasJson = true;
    }
    for (const [stem, info] of stems.entries()) {
      const pidAlive = await this._isPidAlive(info.pid);
      const sockPath = PathUtils.join(directory, `${stem}.sock`);
      const jsonPath = PathUtils.join(directory, `${stem}.json`);
      let stale = pidAlive === false;
      if (!stale && info.hasSock) {
        const sockAlive = await this._probeUnixSocketAlive(sockPath);
        if (sockAlive === false) {
          stale = true;
        }
      } else if (!stale && !info.hasSock && pidAlive === null) {
        // Discovery file with no socket at all on non-Linux POSIX (not TCP): check transport field.
        try {
          const parsed = await IOUtils.readJSON(jsonPath);
          if (parsed?.transport !== "tcp") {
            stale = true;
          }
        } catch {
          stale = true;
        }
      }
      if (stale) {
        await IOUtils.remove(jsonPath, { ignoreAbsent: true }).catch(() => {});
        await IOUtils.remove(sockPath, { ignoreAbsent: true }).catch(() => {});
      }
    }
  },

  async _syncManagementToken() {
    const tokenPath = PathUtils.join(PathUtils.profileDir, MANAGEMENT_TOKEN_FILENAME);
    if (!this._managementEnabled()) {
      this.managementToken = "";
      // Always sweep any stale token file left by a prior crash (#16).
      await IOUtils.remove(tokenPath, { ignoreAbsent: true }).catch(() => {});
      if (this._managementTokenFile && this._managementTokenFile !== tokenPath) {
        await IOUtils.remove(this._managementTokenFile, { ignoreAbsent: true }).catch(() => {});
      }
      this._managementTokenFile = null;
      return;
    }
    if (!this.managementToken) {
      this.managementToken = randomToken();
    }
    const temp = await IOUtils.createUniqueFile(PathUtils.profileDir, `.${MANAGEMENT_TOKEN_FILENAME}.`, 0o600);
    try {
      await IOUtils.writeUTF8(temp, this.managementToken + "\n");
      await IOUtils.move(temp, tokenPath);
      try {
        await IOUtils.setPermissions(tokenPath, 0o600);
      } catch {}
      this._managementTokenFile = tokenPath;
    } finally {
      await IOUtils.remove(temp, { ignoreAbsent: true }).catch(() => {});
    }
  },

  async _publishDiscovery(layout, startedAt, endpoint) {
    const requireClientTokens = this._requireClientTokens();
    const discovery = {
      version: 1,
      pid: layout.pid,
      profile_hash: layout.profileHash,
      profile_name: PathUtils.filename(PathUtils.profileDir) ?? "default",
      profile_path: PathUtils.profileDir,
      instance_name: this._instanceName(),
      version_string: String(Services.appinfo?.version || AGENT_SERVER_VERSION),
      protocol_version: AGENT_PROTOCOL_VERSION,
      management_enabled: this._managementEnabled(),
      require_client_tokens: requireClientTokens,
      socket_path: layout.socketPath,
      auth_token: requireClientTokens ? "" : this.authToken,
      started_at: startedAt,
    };
    if (endpoint) {
      discovery.transport = "tcp";
      discovery.endpoint = endpoint;
      discovery.profile_dir = PathUtils.profileDir;
    }
    const temp = await IOUtils.createUniqueFile(
      layout.directory,
      `.${layout.discoveryName}.`,
      0o600,
    );
    try {
      await IOUtils.writeUTF8(temp, JSON.stringify(discovery));
      await IOUtils.move(temp, layout.discoveryPath);
      this._discoveryFile = layout.discoveryPath;
      this._lastLayout = layout;
      this._lastEndpoint = endpoint ?? null;
    } finally {
      await IOUtils.remove(temp, { ignoreAbsent: true });
    }
  },

  async _start() {
    if (this._listening) {
      return;
    }
    await BrandAgentManager.init();
    await BrandAgentAudit.init();
    await this.reloadClientAcls();
    const platform = Services.appinfo.OS;
    const pid = numberOrZero(Services.appinfo.processID);
    const profileHash = this._profileHash();
    let layout;
    if (platform === "WINNT") {
      const localAppData = Services.env.get("LOCALAPPDATA");
      if (!PathUtils.isAbsolute(localAppData)) {
        throw new Error("Invalid LOCALAPPDATA directory");
      }
      const directory = this._configuredSocketDir() || PathUtils.join(localAppData, "bb");
      const discoveryName = `${profileHash.slice(0, 8)}-${pid}.json`;
      layout = {
        directory, discoveryName, pid, profileHash, socketPath: "",
        discoveryPath: PathUtils.join(directory, discoveryName),
      };
      await IOUtils.makeDirectory(directory, { createAncestors: true });
      const file = new FileUtils.File(directory);
      if (file.isSymlink() || !file.isDirectory()) {
        throw new Error(`Unsafe agent discovery directory: ${directory}`);
      }
    } else {
      const socketDir = this._configuredSocketDir();
      const stateHome = Services.env.get("XDG_STATE_HOME") || "";
      const homeDir = Services.env.get("HOME") || "";
      const runtimeDir = Services.env.get("XDG_RUNTIME_DIR") || "";
      const { uid, gid } = await this._resolveUidAndGid();
      layout = computeAgentSocketLayout({
        socketDir,
        stateHome,
        homeDir,
        runtimeDir,
        uid,
        profileHash,
        pid,
        platform,
      });
      await this._ensurePrivateDirectory(layout, gid);
      await this._sweepStaleFiles(layout.directory, pid);
      await IOUtils.remove(layout.socketPath, { ignoreAbsent: true });
    }

    const socket = Cc["@mozilla.org/network/server-socket;1"].createInstance(Ci.nsIServerSocket);
    this._listening = socket;
    this._socketFile = layout.socketPath || null;
    this._startedAt = Date.now();
    this._startedAtIso = new Date(this._startedAt).toISOString();
    let endpoint;
    try {
      this.authToken = randomToken();
      await this._syncManagementToken();
      if (platform === "WINNT") {
        socket.init(0, true, -1);
        endpoint = `127.0.0.1:${socket.port}`;
      } else {
        // The private directory protects the socket during bind and chmod.
        socket.initWithFilename(new FileUtils.File(layout.socketPath), 0o600, 64);
      }
      await this._publishDiscovery(layout, this._startedAtIso, endpoint);
      socket.asyncListen(this);
    } catch (ex) {
      try {
        await this._stop();
      } catch (cleanupError) {
        console.error("BrandAgentServer: failed to clean up listener startup", cleanupError);
      }
      throw ex;
    }
    console.info(`BrandAgentServer: listening on ${endpoint ?? layout.socketPath}`);
  },

  _captureRuntimeFiles() {
    // Keep paths visible to the final shutdown observers across IOUtils awaits.
    for (const path of [this._discoveryFile, this._socketFile, this._managementTokenFile]) {
      if (path) {
        this._pendingUnlinks.add(path);
      }
    }
    this._discoveryFile = null;
    this._socketFile = null;
    this._managementTokenFile = null;
    this._lastLayout = null;
    this._lastEndpoint = null;
  },

  _unlinkRuntimeFilesSync(paths) {
    for (const path of paths) {
      try {
        new FileUtils.File(path).remove(false);
      } catch (ex) {
        if (ex?.name !== "NS_ERROR_FILE_NOT_FOUND" && ex?.code !== "ENOENT" &&
            !(typeof Cr !== "undefined" && ex?.result === Cr.NS_ERROR_FILE_NOT_FOUND)) {
          console.error(`BrandAgentServer: failed to remove ${path}`, ex);
          continue;
        }
      }
      this._pendingUnlinks.delete(path);
    }
  },

  async _stop() {
    const socket = this._listening;
    this._listening = null;
    this.authToken = "";
    this.managementToken = "";
    try {
      socket?.close();
    } catch {}
    for (const client of this._clients) {
      try {
        client.close();
      } catch (ex) {
        console.error("BrandAgentServer: failed to close client", ex);
      }
    }
    this._clients.clear();

    this._captureRuntimeFiles();
    if (this._quitting) {
      this._unlinkRuntimeFilesSync(this._pendingUnlinks);
    } else {
      for (const path of this._pendingUnlinks) {
        try {
          await IOUtils.remove(path, { ignoreAbsent: true });
          this._pendingUnlinks.delete(path);
        } catch {
          if (this._pendingUnlinks.has(path)) {
            this._unlinkRuntimeFilesSync([path]);
          }
        }
      }
    }
    if (socket) {
      await BrandAgentManager.stopAllSessions();
    }
  },

  onSocketAccepted(serverSocket, transport) {
    let client;
    try {
      if (serverSocket !== this._listening || !this._enabled() ||
          this._clients.size >= MAX_CLIENTS) {
        transport.close(Cr.NS_BINDING_ABORTED);
        return;
      }
      client = new AgentClientConnection(this, transport);
      this._clients.add(client);
      client.start();
    } catch (ex) {
      console.error("BrandAgentServer: unable to accept client", ex);
      if (client) {
        client.close();
        return;
      }
      try {
        transport.close(Cr.NS_BINDING_ABORTED);
      } catch (closeError) {}
    }
  },

  onStopListening(serverSocket) {
    if (serverSocket !== this._listening) {
      return;
    }
    this._syncPromise = this._syncPromise.then(() => {
      if (serverSocket === this._listening) {
        return this._stop();
      }
    }).catch((ex) => {
      console.error("BrandAgentServer: stop listening cleanup failed", ex);
    });
  },
};
