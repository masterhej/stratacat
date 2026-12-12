import { Subprocess } from "resource://gre/modules/Subprocess.sys.mjs";
import {
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
} from "resource://gre/modules/Timer.sys.mjs";
import { isRoutedBrand, resolveRoutePolicy, routeStatus } from "resource:///modules/brandbrowser/core/BrandRoutePolicy.mjs";
import {
  BrandCatalog,
  sha256Hex,
  TUNNEL_CONFIG_LIMITS,
} from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  BrandRouter: "resource:///modules/brandbrowser/BrandRouter.sys.mjs",
});

const proxyService =
  Services.pps ??
  Cc["@mozilla.org/network/protocol-proxy-service;1"].getService(
    Ci.nsIProtocolProxyService,
  );
const DNS_AT_PROXY = Ci.nsIProxyInfo.TRANSPARENT_PROXY_RESOLVES_HOST;
const MISSING_TUNNEL = Symbol("missing tunnel");
const LINK_CHANGE = "network:link-status-changed";
const tunnels = new Map();
const routedRoutes = new Map();
const proxyInfoCache = new Map();
const transitioning = new Set();
const activeRequests = new Map();

function contextId(channel) {
  const info = channel?.loadInfo;
  let id = 0;
  for (const candidate of [
    info?.originAttributes?.userContextId,
    info?.triggeringPrincipal?.originAttributes?.userContextId,
    info?.loadingPrincipal?.originAttributes?.userContextId,
  ]) {
    if (candidate) {
      if (id && id !== candidate) {
        throw new Error("Conflicting channel container identities");
      }
      id = candidate;
    }
  }
  return id;
}

function cancelContext(id) {
  const requests = activeRequests.get(id);
  activeRequests.delete(id);
  for (const channel of requests ?? []) {
    try {
      channel.cancel(Cr.NS_ERROR_PROXY_CONNECTION_REFUSED);
    } catch (error) {
      console.error("BrandTunnelManager: failed to cancel HTTP channel", error);
    }
  }
  // Upgraded sockets outlive their HTTP handshake. Gecko registers each
  // open WebSocketChannel for link changes until that socket shuts down.
  try {
    for (const observer of Services.obs.enumerateObservers(LINK_CHANGE)) {
      try {
        if (observer instanceof Ci.nsIWebSocketChannel && contextId(observer) === id) {
          observer.close(Ci.nsIWebSocketChannel.CLOSE_GOING_AWAY, "");
        }
      } catch (error) {
        console.error("BrandTunnelManager: failed to close WebSocket", error);
      }
    }
  } catch (error) {
    console.error("BrandTunnelManager: failed to enumerate WebSockets", error);
  }
}

let bridge;
let child;

// The Unix bridge handles SIGTERM by tearing down its child tunnels. Watch
// Gecko's stdin pipe so that cleanup also runs if the parent process crashes.
// The executable and every argument are passed as separate positional values.
const watchParent = `
  exec 3<&0
  "$@" </dev/null &
  bridge_pid=$!
  (read -r ignored <&3; kill -TERM "$bridge_pid" 2>/dev/null) &
  watcher_pid=$!
  trap 'kill -TERM "$bridge_pid" 2>/dev/null' TERM INT
  wait "$bridge_pid"
  result=$?
  if kill -0 "$bridge_pid" 2>/dev/null; then wait "$bridge_pid"; fi
  kill "$watcher_pid" 2>/dev/null
  wait "$watcher_pid" 2>/dev/null
  exit "$result"
`;

function greBinaryFile(leafName) {
  const binary = Services.dirsvc.get("GreBinD", Ci.nsIFile).clone();
  binary.append(leafName);
  return binary;
}

function resolveBridgeBinary() {
  const windows = Services.appinfo.OS === "WINNT";
  const primary = greBinaryFile(
    windows ? "stratacat-vpn-bridge.exe" : "stratacat-vpn-bridge",
  );
  if (primary.exists()) {
    return primary;
  }
  const legacy = greBinaryFile(
    windows ? "brandbrowser-vpn-bridge.exe" : "brandbrowser-vpn-bridge",
  );
  return legacy.exists() ? legacy : primary;
}

function portOf(endpoint) {
  const match = /^127\.0\.0\.1:(\d+)$/.exec(endpoint);
  const port = Number(match?.[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid VPN bridge endpoint");
  }
  return port;
}

// The bridge prints one control address, then may keep logging until exit.
export async function readBridgePort(stdout) {
  let output = "";
  while (!output.includes("\n")) {
    const chunk = await stdout.readString();
    if (!chunk || output.length >= 128) {
      throw new Error("Missing VPN bridge control address");
    }
    output += chunk;
  }
  const line = output.slice(0, output.indexOf("\n")).trim();
  const port = portOf(line.replace(/^control address: /, ""));
  (async () => {
    while (await stdout.readString()) {
      // Consume logs without retaining them or blocking the control API.
    }
  })().catch(() => {}); // Process shutdown can close the pipe during a read.
  return port;
}

async function stopBridge(proc) {
  // EOF starts cleanup in the Windows bridge or the Unix watchdog.
  proc.stdin.close().catch(() => {});
  // The bridge allows five seconds for the server and fifteen for tunnels.
  const timeout = setTimeout(() => {
    proc.kill().catch(() => {});
  }, 21000);
  try {
    await proc.wait();
  } finally {
    clearTimeout(timeout);
  }
}

async function launchBridge() {
  const token =
    Services.uuid.generateUUID().toString() +
    Services.uuid.generateUUID().toString();
  const binary = resolveBridgeBinary();
  if (!binary.exists()) {
    throw new PermanentTunnelError("VPN bridge executable is missing", "binary_missing");
  }
  const args = [
    "serve-control",
    "-addr",
    "127.0.0.1:0",
    "-workdir",
    PathUtils.join(PathUtils.profileDir, "vpn-bridge"),
  ];
  const unix = Services.appinfo.OS !== "WINNT";
  const proc = await Subprocess.call({
    command: unix ? "/bin/sh" : binary.path,
    arguments: unix
      ? ["-c", watchParent, "stratacat-vpn-bridge", binary.path, ...args]
      : [...args, "-parent-eof"],
    environmentAppend: true,
    environment: {
      STRATACAT_VPN_BRIDGE_TOKEN: token,
      BRANDBROWSER_VPN_BRIDGE_TOKEN: token,
    },
  });
  child = proc;
  proc.wait().then(() => {
    if (child !== proc) {
      return;
    }
    child = bridge = null;
    for (const entry of tunnels.values()) {
      entry.generation++;
      if (!entry.permanentError) {
        entry.reasonCode = "bridge_crashed";
        entry.lastError = "VPN bridge exited";
      }
      entry.status = "blocked";
      entry.proxy = null;
      entry.proxyInfo = null;
      entry.bridgeRequested = false;
      entry.needsReverify = false;
      cancelContext(entry.userContextId);
      entry.started = false;
      entry.readinessDeadline = null;
    }
    BrandCatalog.notifyListeners("status");
  });
  let timeout;
  try {
    const port = await Promise.race([
      readBridgePort(proc.stdout),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("VPN bridge startup timed out")), 10000);
      }),
    ]);
    return { base: "http://127.0.0.1:" + port, token };
  } catch (error) {
    await stopBridge(proc);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

class PermanentTunnelError extends Error {
  constructor(message, reasonCode = "config_invalid") {
    super(message);
    this.reasonCode = reasonCode;
  }
}

class ConfigIntegrityError extends PermanentTunnelError {}

async function readConfig(route) {
  if (!/^[a-f0-9]{64}$/.test(route.configId)) {
    throw new PermanentTunnelError("Missing tunnel config");
  }
  const extension = route.type === "wireguard" ? ".conf" : ".ovpn";
  const path = PathUtils.join(PathUtils.profileDir, "routes", route.configId + extension);
  const limit = TUNNEL_CONFIG_LIMITS[route.type];
  const bytes = await IOUtils.read(path, { maxBytes: limit + 1 });
  if (bytes.length > limit) {
    throw new ConfigIntegrityError("Tunnel configuration exceeds the size limit");
  }
  if (sha256Hex(bytes) !== route.configId) {
    throw new ConfigIntegrityError("Tunnel configuration digest does not match its ID");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new PermanentTunnelError("Invalid tunnel configuration encoding");
  }
}

async function request(path, method, body, { allowMissing = false, missingValue = null, signal } = {}) {
  bridge ??= launchBridge().catch((error) => {
    bridge = null;
    throw error;
  });
  const { base, token } = await bridge;
  const timeout = AbortSignal.timeout(20000);
  const response = await fetch(base + path, {
    method,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (allowMissing && response.status === 404) {
    return missingValue;
  }
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    if (response.status === 400 || response.status === 413) {
      throw new PermanentTunnelError(
        details?.error || "Invalid VPN configuration",
        details?.reason_code || "config_invalid",
      );
    }
    const error = new Error(details?.error || "Bridge request failed (" + response.status + ")");
    if (details?.reason_code) {
      error.reasonCode = details.reason_code;
    }
    throw error;
  }
  return response.status === 204 ? null : response.json();
}

const isTunnel = (route) => ["wireguard", "openvpn"].includes(route?.type);
const routeKey = (route) => JSON.stringify([route.type, route.configId, route.failClosed !== false]);

function awaitingReadiness(entry) {
  // Include the final poll that observes the deadline expiring.
  return entry?.status === "pending" && entry.readinessDeadline != null;
}

function fenceMandatoryRoutes() {
  // Fence and cancel synchronously, before any queued bridge I/O.
  const next = new Map();
  for (const { userContextId: id, route } of BrandCatalog.getCachedBrands()) {
    const policy = resolveRoutePolicy(route);
    if (isRoutedBrand(route)) {
      const key = policy.tunneled ? routeKey(route) : JSON.stringify([policy.type, policy.proxy, route.failClosed !== false]);
      if (routedRoutes.get(id) !== key) {
        if (policy.tunneled) {
          transitioning.add(id);
        } else {
          transitioning.delete(id);
        }
        cancelContext(id);
      }
      next.set(id, key);
    }
  }
  for (const id of routedRoutes.keys()) {
    if (!next.has(id)) {
      cancelContext(id);
      transitioning.delete(id);
    }
  }
  routedRoutes.clear();
  proxyInfoCache.clear();
  for (const [id, key] of next) {
    routedRoutes.set(id, key);
  }
}

function publish(entry, state) {
  if (state.id === entry.bridgeId && state.permanent) {
    throw new PermanentTunnelError(state.error || "Tunnel prerequisite unavailable", state.reason_code || "tunnel_unavailable");
  }
  if (
    state.id !== entry.bridgeId ||
    state.state !== "running" ||
    !state.username ||
    !state.password
  ) {
    throw new Error(state.error || "Tunnel is unavailable");
  }
  entry.proxy = {
    type: "socks",
    host: "127.0.0.1",
    port: portOf(state.endpoint),
    username: state.username,
    password: state.password,
  };
  entry.proxyInfo = proxyInfo(entry.proxy, entry.bridgeId);
  entry.status = "connected";
}

function hasProxyEndpoint(proxy) {
  return Boolean(proxy?.host) && Number.isInteger(proxy.port) &&
    proxy.port >= 1 && proxy.port <= 65535;
}

function proxyInfo(proxy, uuid) {
  if (!hasProxyEndpoint(proxy)) {
    throw new Error("Missing route endpoint");
  }
  return proxyService.newProxyInfoWithAuth(
    proxy.type === "socks5" ? "socks" : proxy.type,
    proxy.host,
    proxy.port,
    proxy.username ?? "",
    proxy.password ?? "",
    "",
    uuid,
    DNS_AT_PROXY,
    0,
    null,
  );
}

export const BrandTunnelManager = {
  QueryInterface: ChromeUtils.generateQI([
    "nsIProtocolProxyChannelFilter",
    "nsIObserver",
  ]),
  _registered: false,
  _ready: false,
  _queue: Promise.resolve(),

  registerFilter() {
    if (this._registered) {
      return;
    }
    proxyService.registerChannelFilter(this, 0xfffffffe);
    Services.obs.addObserver(this, LINK_CHANGE);
    Services.obs.addObserver(this, "http-on-opening-request");
    Services.obs.addObserver(this, "http-on-stop-request");
    Services.obs.addObserver(this, "http-on-failed-opening-request");
    this._registered = true;
  },

  async init() {
    this.registerFilter();
    try {
      await BrandCatalog.init();
      this._catalogUnavailable = false;
    } catch (error) {
      this._catalogUnavailable = true;
      throw error;
    }
    if (this._ready) {
      return;
    }
    this._ready = true;
    this._unsubscribe = BrandCatalog.subscribe((topic) => {
      if (topic === "brands") {
        this._sync().catch(console.error);
      }
    });
    this._unregisterStatus = BrandCatalog.registerStatusProvider((uuid) => ({
      vpn: this.getTunnelStatus(uuid),
    }));
    await this._sync();
  },

  _syncPollTimer() {
    const hasTunnels = tunnels.size > 0;
    if (this._ready && hasTunnels) {
      if (this._timer == null) {
        this._timer = setInterval(
          () => this._sync(true).catch(console.error),
          10000,
        );
      }
    } else if (this._timer != null) {
      clearInterval(this._timer);
      this._timer = null;
    }
  },

  _run(operation) {
    const result = this._queue.then(operation);
    this._queue = result.catch(() => {});
    return result;
  },

  _sync(poll = false, readinessOnly = false) {
    if (!this._ready) {
      return Promise.resolve();
    }
    if (poll && this._poll) {
      this._pollPending ||= !readinessOnly;
      return this._poll;
    }
    if (!poll) {
      this._pollAbort?.abort();
      fenceMandatoryRoutes();
    }
    const controller = poll ? new AbortController() : null;
    if (poll) {
      this._pollAbort = controller;
    }
    const refresh = this._run(() => this._refresh(poll, controller?.signal, readinessOnly))
      .finally(() => this._scheduleReadinessPoll());
    if (!poll) {
      return refresh;
    }
    this._poll = refresh.finally(() => {
      this._poll = this._pollAbort = null;
      if (this._pollPending && this._ready) {
        this._pollPending = false;
        this._sync(true).catch(console.error);
      }
    });
    return this._poll;
  },

  _scheduleReadinessPoll() {
    if (this._ready && this._readinessTimer == null && Array.from(tunnels.values()).some(awaitingReadiness)) {
      this._readinessTimer = setTimeout(() => {
        this._readinessTimer = null;
        this._sync(true, true).catch(console.error);
      }, 350);
    }
  },

  async _refresh(poll, signal, readinessOnly) {
    if (!this._ready || signal?.aborted) {
      return;
    }
    let statusChanged = false;
    for (const [uuid, entry] of tunnels) {
      const brand = BrandCatalog.getCachedBrand(uuid);
      if (!this._ready || signal?.aborted) {
        return;
      }
      if (!readinessOnly && (
        entry.cleanupPending ||
        !isTunnel(brand?.route) ||
        BrandCatalog.isDeletionPendingCached(uuid) ||
        routeKey(brand.route) !== entry.key
      )) {
        try {
          await this._stop(uuid);
          statusChanged = true;
        } catch (error) {
          console.error("BrandTunnelManager: cleanup pending", error);
        }
      }
    }
    for (const brand of BrandCatalog.getCachedBrands()) {
      if (!this._ready || signal?.aborted) {
        return;
      }
      const { uuid, route } = brand;
      if (!isTunnel(route) || lazy.BrandRouter.isContextBlocked(brand.userContextId)) {
        continue;
      }
      let entry = tunnels.get(uuid);
      if (entry?.permanentError && entry.key === routedRoutes.get(brand.userContextId)) {
        transitioning.delete(brand.userContextId);
      }
      if (entry?.cleanupPending || entry?.permanentError ||
          (readinessOnly && !awaitingReadiness(entry)) ||
          (entry?.started && !poll && entry.status !== "pending" && !transitioning.has(brand.userContextId))) {
        continue;
      }
      const prevStatus = entry?.status ?? null;
      const prevReason = entry?.reasonCode ?? null;
      if (!entry) {
        entry = {
          uuid,
          userContextId: brand.userContextId,
          bridgeId: Services.uuid.generateUUID().toString().slice(1, -1),
          key: routeKey(route),
          generation: 0,
          status: "pending",
          reasonCode: "handshaking",
          started: false,
          proxy: null,
          proxyInfo: null,
        };
        tunnels.set(uuid, entry);
        statusChanged = true;
      }
      const generation = entry.generation;
      const wasConnected = entry.status === "connected";
      const path = "/tunnels/" + entry.bridgeId;
      let state;
      try {
        if (entry.needsReverify && entry.bridgeRequested) {
          state = await request(path + "/reverify", "POST", undefined, {
            allowMissing: true, missingValue: MISSING_TUNNEL, signal,
          });
          if (state === MISSING_TUNNEL) {
            // A restarted bridge has no such tunnel. An older bridge that
            // still owns it cannot certify liveness with an ordinary GET.
            if (await request(path, "GET", undefined, { allowMissing: true, signal })) {
              throw new Error("Bridge cannot reverify the running tunnel");
            }
            entry.started = entry.bridgeRequested = false;
            state = null;
          }
        }
        if (!state && !entry.started) {
          const config = await readConfig(route);
          if (!this._ready || signal?.aborted) {
            return;
          }
          // A timed-out POST may already have created the tunnel.
          const existing = await request(
            "/tunnels/" + entry.bridgeId,
            "GET",
            undefined,
            { allowMissing: true, signal },
          );
          if (!this._ready || signal?.aborted) {
            return;
          }
          entry.bridgeRequested = true;
          state =
            existing ??
            (await request("/tunnels", "POST", {
              id: entry.bridgeId,
              type: route.type,
              config,
            }));
        } else if (!state) {
          state = await request(path, "GET", undefined, { signal });
        }
        if (!this._ready || signal?.aborted) {
          return;
        }
        if (entry.generation !== generation) {
          continue;
        }
        if (state && !readinessOnly && !state.permanent && ["stopped", "failed", "error"].includes(state.state)) {
          if (wasConnected) {
            entry.status = "blocked";
            entry.proxy = null;
            entry.proxyInfo = null;
            cancelContext(brand.userContextId);
          }
          entry.readinessDeadline = null;
          state = await request(path + "/start", "POST");
          if (!this._ready || signal?.aborted) {
            return;
          }
          if (entry.generation !== generation) {
            continue;
          }
        }
        entry.needsReverify = false;
        entry.started = true;
        const current = BrandCatalog.getCachedBrand(uuid);
        if (!isTunnel(current?.route) || routeKey(current.route) !== entry.key ||
            lazy.BrandRouter.isContextBlocked(brand.userContextId)) {
          continue;
        }
        if (state.id === entry.bridgeId && state.state === "starting") {
          const now = Date.now();
          entry.readinessDeadline ??= now + 20000;
          entry.status = now >= entry.readinessDeadline ? "blocked" : "pending";
          entry.proxy = null;
          entry.proxyInfo = null;
          entry.reasonCode = state.reason_code || "handshaking";
          entry.lastError = state.error || null;
        } else {
          entry.readinessDeadline = null;
          publish(entry, state);
          entry.reasonCode = entry.lastError = null;
        }
      } catch (error) {
        if (signal?.aborted) {
          return;
        }
        if (entry.generation !== generation) {
          continue;
        }
        entry.reasonCode = error.reasonCode || state?.reason_code ||
          (error.name === "NotFoundError" ? "config_invalid" : "tunnel_unavailable");
        entry.lastError = error.message;
        if (error instanceof PermanentTunnelError || error.name === "NotFoundError") {
          entry.permanentError = error;
          console.error("BrandTunnelManager:", error.message);
        }
        entry.status = "blocked";
        entry.proxy = null;
        entry.proxyInfo = null;
      }
      if ((wasConnected && entry.status !== "connected") ||
          entry.permanentError instanceof ConfigIntegrityError) {
        cancelContext(brand.userContextId);
      }
      if (routedRoutes.get(brand.userContextId) === entry.key) {
        transitioning.delete(brand.userContextId);
      }
      if (entry.status !== prevStatus || entry.reasonCode !== prevReason) {
        statusChanged = true;
      }
    }
    this._syncPollTimer();
    if (this._ready && statusChanged) {
      BrandCatalog.notifyListeners("status");
    }
  },

  async _stop(uuid) {
    const entry = tunnels.get(uuid);
    if (!entry) {
      return;
    }
    entry.status = "blocked";
    entry.proxy = null;
    entry.proxyInfo = null;
    entry.cleanupPending = true;
    if (entry.bridgeRequested) {
      await request("/tunnels/" + entry.bridgeId, "DELETE", undefined, { allowMissing: true });
    }
    tunnels.delete(uuid);
    this._syncPollTimer();
  },

  stopTunnel(uuid) {
    const brand = BrandCatalog.getCachedBrand(uuid);
    if (brand) {
      cancelContext(brand.userContextId);
    }
    this._pollAbort?.abort();
    return this._run(() => this._stop(uuid));
  },

  _policy(brand) {
    const route = brand?.route;
    if (!isTunnel(route)) {
      return resolveRoutePolicy(route, isRoutedBrand(route) ? { mandatory: route.failClosed !== false } : {});
    }
    const entry = tunnels.get(brand.uuid);
    const current = entry?.key === routeKey(route) ? entry : null;
    const status = !transitioning.has(brand.userContextId) ? current?.status ?? "pending" : "pending";
    const mandatory = route.failClosed !== false || current?.permanentError instanceof ConfigIntegrityError;
    return resolveRoutePolicy({ ...route, status }, { mandatory });
  },

  getTunnelStatus(uuid) {
    const brand = BrandCatalog.getCachedBrand(uuid);
    if (!brand?.route || brand.route.type === "direct") {
      return null;
    }
    if (BrandCatalog.isDeletionPendingCached(uuid)) {
      return "blocked";
    }
    return routeStatus(this._policy(brand));
  },

  getBlockDetails(userContextId) {
    const id = Number(userContextId);
    if (!Number.isInteger(id) || id < 6 || lazy.BrandRouter.isContextBlocked(id)) {
      return null;
    }
    const brand = BrandCatalog.getCachedBrandByContextId(id);
    const entry = tunnels.get(brand?.uuid);
    const currentEntry = isTunnel(brand?.route) && !transitioning.has(id) &&
      entry?.key === routeKey(brand.route) ? entry : null;
    let status = "blocked";
    let reasonCode;
    if (!this._ready) {
      if (this._catalogUnavailable && BrandCatalog.canUseNativeRouteDuringRecovery(id)) {
        return null;
      }
      reasonCode = "catalog_unavailable";
    } else {
      const policy = this._policy(brand);
      if (policy.action === "proxy" && !hasProxyEndpoint(policy.proxy)) {
        reasonCode = "config_invalid";
      } else {
        if (!isRoutedBrand(brand?.route) || policy.action !== "block") {
          return null;
        }
        status = routeStatus(policy);
        reasonCode = currentEntry?.reasonCode || (status === "pending" ? "handshaking" : "tunnel_unavailable");
      }
    }
    return {
      blocked: true,
      brandUuid: brand?.uuid ?? null,
      brandName: brand?.name ?? null,
      userContextId: id,
      routeType: brand?.route?.type ?? null,
      status,
      reasonCode,
      detail: currentEntry?.lastError ?? null,
    };
  },

  _requestReverification(entry) {
    entry.generation++;
    entry.needsReverify = true;
    entry.readinessDeadline = null;
    entry.status = "pending";
    entry.reasonCode = "handshaking";
    entry.lastError = null;
    entry.proxy = null;
    entry.proxyInfo = null;
  },

  async reconnect(uuid) {
    const brand = BrandCatalog.getCachedBrand(uuid);
    if (!isTunnel(brand?.route) || lazy.BrandRouter.isContextBlocked(brand.userContextId)) {
      return;
    }
    const entry = tunnels.get(uuid);
    if (entry) {
      entry.permanentError = null;
      this._requestReverification(entry);
      cancelContext(brand.userContextId);
    }
    BrandCatalog.notifyListeners("status");
    await this._sync(false);
  },

  applyFilter(channel, previous, callback) {
    let result;
    try {
      const id = contextId(channel);
      result = this._filterForContext(id, previous);
    } catch {
      // Cancel first. A non-DIRECT terminal proxy also protects consumers that
      // use the filter result separately from the canceled channel.
      try {
        channel?.cancel(Cr.NS_ERROR_PROXY_CONNECTION_REFUSED);
      } catch (ex) {}
      result = proxyInfo(
        { type: "socks", host: "127.0.0.1", port: 1 },
        "blocked",
      );
    }
    callback.onProxyFilterResult(result);
  },

  _filterForContext(id, previous) {
    if (!id) {
      return previous;
    }
    if (lazy.BrandRouter.isContextBlocked(id)) {
      throw new Error("Blocked profile");
    }
    if (!this._ready) {
      if (this._catalogUnavailable && BrandCatalog.canUseNativeRouteDuringRecovery(id)) {
        return previous;
      }
      throw new Error("Profile unavailable");
    }
    const brand = BrandCatalog.getCachedBrandByContextId(id);
    if (brand && (!brand.route || (brand.route.type === "direct" && Object.keys(brand.route).length === 1))) {
      return previous;
    }
    const entry = tunnels.get(brand?.uuid);
    const policy = this._policy(brand);
    switch (policy.action) {
      case "direct":
        return previous;
      case "proxy": {
        let cached = proxyInfoCache.get(brand.uuid);
        if (!cached) {
          cached = proxyInfo(policy.proxy, brand.uuid);
          proxyInfoCache.set(brand.uuid, cached);
        }
        return cached;
      }
      case "tunnel":
        // A replacement tunnel gets its own HTTP connection pool.
        return entry?.proxyInfo ?? proxyInfo(entry?.proxy, entry.bridgeId);
      default:
        throw new Error("Blocked route");
    }
  },

  observe(subject, topic) {
    if (topic === "http-on-opening-request" || topic === "http-on-stop-request" ||
        topic === "http-on-failed-opening-request") {
      if (!(subject instanceof Ci.nsIHttpChannel)) {
        return;
      }
      const channel = subject.QueryInterface(Ci.nsIHttpChannel);
      let id;
      try {
        id = contextId(channel);
      } catch {
        if (topic === "http-on-opening-request") {
          channel.cancel(Cr.NS_ERROR_PROXY_CONNECTION_REFUSED);
        }
        return;
      }
      if (!id) {
        return;
      }
      if (topic === "http-on-failed-opening-request" && this._ready && id >= 6 &&
          isTunnel(BrandCatalog.getCachedBrandByContextId(id)?.route) && this._failureTimer == null) {
        this._failureTimer = setTimeout(() => {
          this._failureTimer = null;
          this._sync(true).catch(console.error);
        }, 100);
      }
      let requests = activeRequests.get(id);
      if (topic === "http-on-opening-request") {
        if (!requests) {
          requests = new Set();
          activeRequests.set(id, requests);
        }
        requests.add(channel);
      } else if (requests) {
        requests.delete(channel);
        if (!requests.size) {
          activeRequests.delete(id);
        }
      }
      return;
    }
    if (topic !== LINK_CHANGE) {
      return;
    }
    for (const brand of BrandCatalog.getCachedBrands()) {
      if (isTunnel(brand.route) || (isRoutedBrand(brand.route) && brand.route.failClosed !== false)) {
        const entry = tunnels.get(brand.uuid);
        if (entry && !entry.permanentError && !entry.cleanupPending) {
          this._requestReverification(entry);
        }
        cancelContext(brand.userContextId);
      }
    }
    BrandCatalog.notifyListeners("status");
    Services.obs.notifyObservers(null, "net:cancel-all-connections");
    Services.obs.notifyObservers(null, "net:prune-all-connections");
    if (this._ready) {
      this._sync(true).catch(console.error);
    }
  },

  async shutdown() {
    if (!this._registered) {
      return;
    }
    this._ready = false;
    this._pollPending = false;
    this._pollAbort?.abort();
    clearInterval(this._timer);
    this._timer = null;
    clearTimeout(this._failureTimer);
    this._failureTimer = null;
    clearTimeout(this._readinessTimer);
    this._readinessTimer = null;
    this._unsubscribe?.();
    this._unregisterStatus?.();
    await this._queue;
    const proc = child;
    child = bridge = null;
    if (proc) {
      await stopBridge(proc);
    }
    tunnels.clear();
    proxyInfoCache.clear();
    activeRequests.clear();
    transitioning.clear();
    routedRoutes.clear();
    proxyService.unregisterChannelFilter(this);
    Services.obs.removeObserver(this, LINK_CHANGE);
    Services.obs.removeObserver(this, "http-on-opening-request");
    Services.obs.removeObserver(this, "http-on-stop-request");
    Services.obs.removeObserver(this, "http-on-failed-opening-request");
    this._registered = false;
  },
};
