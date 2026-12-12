import { Subprocess } from "resource://gre/modules/Subprocess.sys.mjs";
import { FileUtils } from "resource://gre/modules/FileUtils.sys.mjs";
import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  AGENT_CAPABILITIES,
  AGENT_PROTOCOL_VERSION,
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
import { BrandAgentManager } from "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs";

const ENABLED_PREF = "stratacat.agent.enabled";
const ENABLE_ENV = "STRATACAT_ENABLE_AGENT";
const LEGACY_ENABLE_ENV = "BRANDBROWSER_ENABLE_AGENT";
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
    this.boundSessionIds = new Set();
    this.clientName = "";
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
        // The manager serializes mutations. Control messages on this same
        // stream must remain dispatchable while an input waits on a dialog.
        this._processFrame(frame).catch(() => this.close()).finally(() => {
          this.pendingRequests--;
        });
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
    try {
      const result = await this._dispatchAuthenticated(request);
      if (!request.notification) {
        this.send(makeRpcResult(request.id, result));
      }
    } catch (ex) {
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

  async _dispatchAuthenticated(request) {
    const { method, params } = request;
    if (!isRpcMethod(method)) {
      const error = new Error(`Unknown agent RPC method: ${method}`);
      error.rpcCode = -32601;
      throw error;
    }
    if (method == "auth") {
      return this._authenticate(params);
    }
    if (!this.authenticated) {
      const error = new Error("The first RPC frame must authenticate with a valid token");
      error.rpcCode = -32001;
      error.agentCode = "not_authenticated";
      throw error;
    }
    const methodMeta = METHOD_META[method];
    if (methodMeta?.auth_tier === "management" && this.authScope !== "management") {
      const error = new Error(`Method ${method} requires management scope`);
      error.rpcCode = -32001;
      error.agentCode = "unauthorized_scope";
      throw error;
    }
    if (this.authScope === "session" && (params.session_id !== this.sessionId ||
        method === "session.start" || method === "brands.list")) {
      const error = new Error("This connection is restricted to a different agent session");
      error.rpcCode = -32001;
      error.agentCode = "session_mismatch";
      throw error;
    }
    if (params.session_token != null && method !== "session.attach") {
      const tokenSession = BrandAgentManager.sessionForToken(params.session_token);
      if (!tokenSession || (params.session_id && tokenSession.id != params.session_id)) {
        const error = new Error("Invalid per-session token");
        error.rpcCode = -32001;
        error.agentCode = "invalid_session_token";
        throw error;
      }
    }
    const result = await BrandAgentManager.dispatch(method, params, {
      controlLane: isControlLaneMethod(method),
      connectionId: this.connectionId,
      clientName: this.clientName,
      authScope: this.authScope,
      sendEvent: event => this.send({ jsonrpc: "2.0", method: "agent.event", params: event }),
      stillConnected: () => !this.closed && this.server.listening && this.server._enabled(),
    });
    if ((method === "session.start" || method === "session.attach") && result?.session_id) {
      this.boundSessionIds.add(result.session_id);
      if (method === "session.attach" && this.authScope === "bootstrap") {
        this.authScope = "session";
        this.sessionId = result.session_id;
      }
    }
    return result;
  }

  _authenticate(params) {
    if (this.authenticated) {
      throw new Error("Connection already authenticated");
    }
    const token = typeof params?.token === "string" ? params.token : "";
    if (token && token == this.server.authToken) {
      this.authenticated = true;
      this.authScope = "bootstrap";
      this.sessionId = null;
    } else {
      const session = BrandAgentManager.sessionForToken(token);
      if (!session) {
        const error = new Error("Invalid agent authentication token");
        error.rpcCode = -32001;
        error.agentCode = "invalid_token";
        throw error;
      }
      this.authenticated = true;
      this.authScope = "session";
      this.sessionId = session.id;
      this.boundSessionIds.add(session.id);
      BrandAgentManager.bindConnectionToSession?.(session.id, this.connectionId, {
        sendEvent: event => this.send({ jsonrpc: "2.0", method: "agent.event", params: event }),
      });
    }
    this._clearAuthTimer();
    this.clientName = String(params?.client_name ?? "");
    return {
      ok: true,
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
  _listening: null,
  _syncPromise: Promise.resolve(),
  _clients: new Set(),
  _socketFile: null,
  _discoveryFile: null,
  authToken: "",

  init() {
    if (!this._initialized) {
      this._initialized = true;
      Services.prefs.addObserver(ENABLED_PREF, this);
      this._enqueueSync();
    }
    return this._syncPromise;
  },

  shutdown() {
    if (!this._initialized) {
      return this._syncPromise;
    }
    this._initialized = false;
    try {
      Services.prefs.removeObserver(ENABLED_PREF, this);
    } catch (ex) {}
    this._syncPromise = this._syncPromise.then(() => this._stop()).catch((ex) => {
      console.error("BrandAgentServer: shutdown failed", ex);
    });
    return this._syncPromise;
  },

  QueryInterface: ChromeUtils.generateQI(["nsIObserver", "nsIServerSocketListener"]),

  observe(subject, topic, data) {
    if (data == ENABLED_PREF || topic == "nsPref:changed") {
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

  _enqueueSync() {
    this._syncPromise = this._syncPromise.then(async () => {
      if (!this._initialized) {
        return;
      }
      if (this._enabled()) {
        await this._start();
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

  _profileHash() {
    return sha256Hex(encoder.encode(PathUtils.profileDir));
  },

  async _readSystemCommand(name, args) {
    const command = await Subprocess.pathSearch(name);
    const child = await Subprocess.call({ command, arguments: args });
    let output = "";
    for (let chunk; (chunk = await child.stdout.readString());) {
      output += chunk;
    }
    const result = await child.wait();
    if (result.exitCode !== 0) {
      throw new Error("Cannot verify local agent socket directory ownership");
    }
    return output.trim();
  },

  async _verifyDirectory(path, uid, privateOnly) {
    // Both versions of stat default to lstat. Check every ancestor, including
    // the sticky bit of a shared temporary directory.
    const darwin = Services.appinfo.OS === "Darwin";
    const stat = await this._readSystemCommand("stat",
      darwin ? ["-f", "%u:%Mp%Lp", "--", path] : ["-c", "%u:%f", "--", path]);
    const [owner, rawMode] = stat.split(":");
    let mode;
    let directory;
    if (darwin) {
      // BSD stat prints the special bits and the permission bits separately.
      if (!/^[0-7]{2,4}$/u.test(rawMode)) {
        throw new Error(`Invalid agent socket directory mode: ${path}`);
      }
      mode = (Number.parseInt(rawMode[0], 8) << 9) | Number.parseInt(rawMode.slice(1), 8);
      const file = new FileUtils.File(path);
      directory = !file.isSymlink() && file.isDirectory();
    } else {
      mode = Number.parseInt(rawMode, 16);
      directory = (mode & 0o170000) === 0o040000;
    }
    const privateDirectory = Number(owner) === uid && (mode & 0o7777) === 0o700;
    const safeParent = (Number(owner) === uid || owner === "0") &&
      (!(mode & 0o022) || (owner === "0" && (mode & 0o1000)));
    if (!directory || !(privateOnly ? privateDirectory : safeParent)) {
      throw new Error(`Unsafe agent socket directory: ${path}`);
    }
  },

  async _ensurePrivateDirectory(layout) {
    const { directory, uid } = layout;
    const components = directory.slice(1).split("/");
    let parent = "";
    for (const component of components.slice(0, -1)) {
      if (!component || component === "." || component === "..") {
        throw new Error("Invalid runtime directory");
      }
      parent += "/" + component;
      await this._verifyDirectory(parent, uid, false);
    }
    await IOUtils.makeDirectory(directory, { permissions: 0o700, createAncestors: false });
    await this._verifyDirectory(directory, uid, true);
  },

  async _publishDiscovery(layout, startedAt, endpoint) {
    const discovery = {
      version: 1,
      pid: layout.pid,
      profile_hash: layout.profileHash,
      profile_name: PathUtils.filename(PathUtils.profileDir) ?? "default",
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
    } finally {
      await IOUtils.remove(temp, { ignoreAbsent: true });
    }
  },

  async _start() {
    if (this._listening) {
      return;
    }
    await BrandAgentManager.init();
    const platform = Services.appinfo.OS;
    const pid = numberOrZero(Services.appinfo.processID);
    const profileHash = this._profileHash();
    let layout;
    if (platform === "WINNT") {
      const localAppData = Services.env.get("LOCALAPPDATA");
      if (!PathUtils.isAbsolute(localAppData)) {
        throw new Error("Invalid LOCALAPPDATA directory");
      }
      const directory = PathUtils.join(localAppData, "bb");
      const discoveryName = `${profileHash.slice(0, 8)}-${pid}.json`;
      layout = {
        directory, discoveryName, pid, profileHash, socketPath: "",
        discoveryPath: PathUtils.join(directory, discoveryName),
      };
      await IOUtils.makeDirectory(directory, { createAncestors: false });
      const file = new FileUtils.File(directory);
      if (file.isSymlink() || !file.isDirectory()) {
        throw new Error(`Unsafe agent discovery directory: ${directory}`);
      }
    } else {
      const runtimeDir = Services.env.get("XDG_RUNTIME_DIR") || "";
      const uidText = await this._readSystemCommand("id", ["-u"]);
      const uid = Number(uidText);
      if (!/^\d+$/u.test(uidText) || !Number.isSafeInteger(uid)) {
        throw new Error("Invalid effective uid");
      }
      layout = computeAgentSocketLayout({ runtimeDir, uid, profileHash, pid, platform });
      await this._ensurePrivateDirectory(layout);
      await IOUtils.remove(layout.socketPath, { ignoreAbsent: true });
    }

    const socket = Cc["@mozilla.org/network/server-socket;1"].createInstance(Ci.nsIServerSocket);
    this._listening = socket;
    this._socketFile = layout.socketPath || null;
    let endpoint;
    try {
      this.authToken = randomToken();
      if (platform === "WINNT") {
        socket.init(0, true, -1);
        endpoint = `127.0.0.1:${socket.port}`;
      } else {
        // The private directory protects the socket during bind and chmod.
        socket.initWithFilename(new FileUtils.File(layout.socketPath), 0o600, 16);
      }
      await this._publishDiscovery(layout, Date.now(), endpoint);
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

  async _stop() {
    const socket = this._listening;
    this._listening = null;
    this.authToken = "";
    try {
      if (socket) {
        try {
          socket.close();
        } catch (ex) {}
      }
      for (const client of this._clients) {
        client.close();
      }
      this._clients.clear();
      if (socket) {
        await BrandAgentManager.stopAllSessions();
      }
    } finally {
      const paths = [this._socketFile, this._discoveryFile];
      this._socketFile = null;
      this._discoveryFile = null;
      for (const path of paths) {
        if (path) {
          try {
            await IOUtils.remove(path, { ignoreAbsent: true });
          } catch (ex) {
            console.error(`BrandAgentServer: failed to remove ${path}`, ex);
          }
        }
      }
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

  onStopListening(socket, status) {
    this._syncPromise = this._syncPromise.then(async () => {
      if (socket === this._listening) {
        await this._stop();
      }
    }).catch((ex) => {
      console.error("BrandAgentServer: listener cleanup failed", status, ex);
    });
  },
};
