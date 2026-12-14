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
  isBrandAllowedByAcl,
  parseClientAclDocument,
} from "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs";
import { BrandAgentAudit } from "resource:///modules/brandbrowser/BrandAgentAudit.sys.mjs";
import { BrandAgentManager } from "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs";

const SHUTDOWN_TOPICS = ["quit-application-granted", "quit-application", "xpcom-shutdown"];
const ENABLED_PREF = "stratacat.agent.enabled";
const MANAGEMENT_PREF = "stratacat.agent.management.enabled";
const SOCKET_DIR_PREF = "stratacat.agent.socketDir";
const INSTANCE_NAME_PREF = "stratacat.agent.instanceName";
const ENABLE_ENV = "STRATACAT_ENABLE_AGENT";
const LEGACY_ENABLE_ENV = "BRANDBROWSER_ENABLE_AGENT";
const MANAGEMENT_ENV = "STRATACAT_AGENT_MANAGEMENT";
const SOCKET_DIR_ENV = "STRATACAT_AGENT_SOCKET_DIR";
const INSTANCE_ENV = "STRATACAT_INSTANCE_NAME";
const MANAGEMENT_TOKEN_FILENAME = "agent-management.token";
const CLIENT_TOKENS_DIRNAME = "agent.tokens";
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_OUTPUT_QUEUE_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_CLIENTS = 32;
const AUTH_DEADLINE_MS = 5000;

const encoder = new TextEncoder();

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
    this.boundSessionIds = new Set();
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
    BrandAgentAudit.record({
      session: sid,
      client: this.clientName || this.clientAcl?.client || this.clientId || this.connectionId,
      brand: sessionSummary?.brandName || String(params.brand ?? result?.brand_name ?? ""),
      tab: tabId,
      method: request.method,
      params,
      url: result?.url ?? tabRec?.browser?.currentURI?.spec ?? sessionSummary?.tabUrls?.get?.(tabId) ?? "",
      outcome,
      ms,
      errorCode,
    });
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
          !constantTimeTokenMatch(token, this.server.authToken) &&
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
    if (this.authenticated && this.authScope === "client_acl" && this.clientAcl && methodMeta?.session) {
      const targetSid = typeof params.session_id === "string" ? params.session_id : "";
      const targetSession = targetSid
        ? (BrandAgentManager.getSessionSummary?.(targetSid) ?? BrandAgentManager._sessions?.get?.(targetSid) ?? null)
        : null;
      if (targetSession) {
        targetBrandAllowed = isBrandAllowedByAcl(this.clientAcl, {
          uuid: targetSession.brandUuid,
          name: targetSession.brandName,
          slug: targetSession.brandSlug,
        });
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

    if (method === "agent.health") {
      if (decision.minimalHealth) {
        return { ok: true };
      }
      return this.server.getHealthInfo();
    }
    if (method === "agent.info") {
      return this.server.getAgentInfo();
    }
    if (method === "audit.query") {
      const queryParams = this.authScope === "client_acl" && this.clientAcl
        ? { ...params, allowedBrands: this.clientAcl.brands }
        : params;
      return BrandAgentAudit.query(queryParams);
    }

    const dispatchParams = (method !== "session.attach" && params && typeof params === "object" && "session_token" in params)
      ? Object.fromEntries(Object.entries(params).filter(([k]) => k !== "session_token"))
      : params;

    const result = await BrandAgentManager.dispatch(method, dispatchParams, {
      controlLane: isControlLaneMethod(method),
      connectionId: this.connectionId,
      sessionId: this.sessionId,
      ownedSessionIds: this.boundSessionIds,
      clientName: this.clientName || this.clientAcl?.client || "",
      clientId: this.clientId || this.clientAcl?.client || "",
      authScope: this.authScope,
      clientAcl: this.clientAcl,
      sendEvent: event => this.send({ jsonrpc: "2.0", method: "agent.event", params: event }),
      stillConnected: () => !this.closed && this.server.listening && this.server._enabled(),
    });
    if ((method === "session.start" || method === "session.attach") && result?.session_id) {
      this.boundSessionIds.add(result.session_id);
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
    } else if (constantTimeTokenMatch(token, this.server.authToken)) {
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
        BrandAgentManager.bindConnectionToSession?.(session.id, this.connectionId, {
          sendEvent: event => this.send({ jsonrpc: "2.0", method: "agent.event", params: event }),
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

  close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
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
    if (data === ENABLED_PREF || data === MANAGEMENT_PREF || topic === "nsPref:changed") {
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

  async reloadClientAcls() {
    const loaded = [];
    if (typeof PathUtils === "undefined" || !PathUtils?.profileDir) {
      this._clientAcls = loaded;
      return loaded;
    }
    const dir = PathUtils.join(PathUtils.profileDir, CLIENT_TOKENS_DIRNAME);
    let children;
    try {
      const dirStat = await IOUtils.stat(dir);
      if (dirStat.type !== "directory" || (dirStat.permissions & 0o077) !== 0) {
        this._clientAcls = loaded;
        return loaded;
      }
      children = await IOUtils.getChildren(dir);
    } catch {
      this._clientAcls = loaded;
      return loaded;
    }
    for (const filePath of children) {
      const isJson = filePath.endsWith(".json");
      const isToken = filePath.endsWith(".token");
      if (!isJson && !isToken) {
        continue;
      }
      try {
        const st = await IOUtils.stat(filePath);
        if (st.type !== "regular" || (st.permissions & 0o077) !== 0 || st.size > 32768) {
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
    this._clientAcls = loaded;
    return loaded;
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
      socket_path: layout.socketPath,
      auth_token: this.authToken,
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
        socket.initWithFilename(new FileUtils.File(layout.socketPath), 0o600, 16);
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
