export const ROUTE_TYPES = Object.freeze(["direct", "socks5", "http", "wireguard", "openvpn"]);
export const PROXIED_ROUTE_TYPES = Object.freeze(["socks5", "http"]);
export const TUNNELED_ROUTE_TYPES = Object.freeze(["wireguard", "openvpn"]);

export function isRoutedBrand(route) {
  return Boolean(route && route.type && route.type !== "direct");
}

function firstDefined(object, keys) {
  if (!object || typeof object !== "object") {
    return undefined;
  }
  for (const key of keys) {
    if (object[key] !== undefined && object[key] !== null) {
      return object[key];
    }
  }
  return undefined;
}

function truthy(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

function falsey(value) {
  return value === false || value === 0 || value === "0" || value === "false";
}

function normalizeType(type) {
  if (typeof type !== "string") {
    return null;
  }
  const normalized = type.trim().toLowerCase().replace(/-/g, "_");
  if (normalized === "socks" || normalized === "socks5h") {
    return "socks5";
  }
  if (normalized === "https_proxy" || normalized === "http_proxy") {
    return "http";
  }
  if (normalized === "wire_guard") {
    return "wireguard";
  }
  if (normalized === "open_vpn") {
    return "openvpn";
  }
  return ROUTE_TYPES.includes(normalized) ? normalized : null;
}

function normalizeRoute(route) {
  if (!route || typeof route !== "object") {
    return null;
  }
  const type = normalizeType(firstDefined(route, ["type", "kind", "protocol", "routeType", "route_type"]));
  return {
    ...route,
    id: firstDefined(route, ["id", "routeId", "route_id"]) ?? null,
    type,
  };
}

function routesIndex(routes) {
  const index = new Map();
  if (routes instanceof Map) {
    for (const [key, value] of routes.entries()) {
      const route = normalizeRoute(value);
      if (route) {
        index.set(String(key), route);
      }
    }
    return index;
  }
  if (Array.isArray(routes)) {
    for (const value of routes) {
      const route = normalizeRoute(value);
      if (route?.id != null) {
        index.set(String(route.id), route);
      }
    }
    return index;
  }
  if (routes && typeof routes === "object") {
    for (const [key, value] of Object.entries(routes)) {
      const route = normalizeRoute(value);
      if (route) {
        index.set(String(key), route.id == null ? { ...route, id: key } : route);
      }
    }
  }
  return index;
}

function looksLikeRoute(value) {
  return value && typeof value === "object" && firstDefined(value, ["type", "kind", "protocol", "routeType", "route_type"]) !== undefined;
}

function normalizeResolveInput(brandOrRoute, routesOrOptions, maybeOptions) {
  let options = maybeOptions && typeof maybeOptions === "object" ? maybeOptions : {};
  if (routesOrOptions && typeof routesOrOptions === "object" && !Array.isArray(routesOrOptions) && !(routesOrOptions instanceof Map)) {
    options = { ...routesOrOptions, ...options };
  }

  let brand = null;
  let route = null;
  if (typeof brandOrRoute === "string") {
    brand = { routeId: brandOrRoute };
  } else if (looksLikeRoute(brandOrRoute) && firstDefined(brandOrRoute, ["routeId", "route_id"]) === undefined) {
    route = normalizeRoute(brandOrRoute);
  } else if (brandOrRoute && typeof brandOrRoute === "object") {
    brand = brandOrRoute;
    if (looksLikeRoute(brandOrRoute.route)) {
      route = normalizeRoute(brandOrRoute.route);
    }
  }

  const routes = options.routes ?? options.routeTable ?? routesOrOptions;
  if (!route) {
    const routeId =
      firstDefined(brand, ["routeId", "route_id", "route"]) ??
      firstDefined(options, ["routeId", "route_id"]);
    if (routeId && typeof routeId === "object") {
      route = normalizeRoute(routeId);
    } else if (routeId != null) {
      route = routesIndex(routes).get(String(routeId)) ?? null;
      if (!route) {
        route = { id: String(routeId), type: null, missing: true };
      }
    }
  }

  if (!route && looksLikeRoute(routesOrOptions)) {
    route = normalizeRoute(routesOrOptions);
  }

  return { brand, route, options };
}

function healthOfRoute(route) {
  if (!route || route.missing === true) {
    return "missing";
  }
  if (
    ["up", "available", "healthy", "enabled"].some((key) => falsey(route[key])) ||
    ["down", "failed", "errored"].some((key) => truthy(route[key]))
  ) {
    return "down";
  }
  const status = String(
    firstDefined(route, ["status", "state", "health", "connectionState", "connection_state"]) ?? "",
  ).trim().toLowerCase();
  if (status === "") {
    return "up";
  }
  if (["up", "connected", "ready", "healthy", "running", "available", "ok", "established"].includes(status)) {
    return "up";
  }
  if (["starting", "connecting", "reconnecting", "initializing", "initialising", "pending"].includes(status)) {
    return "starting";
  }
  if (["error", "errored", "failed", "auth-failed", "auth_failed"].includes(status)) {
    return "errored";
  }
  if (["down", "disconnected", "stopped", "offline", "unavailable", "disabled"].includes(status)) {
    return "down";
  }
  return "down";
}

function mandatoryFor(brand, route, options) {
  const sources = [
    [options, ["mandatory", "routeMandatory", "route_mandatory"]],
    [brand, ["routeMandatory", "route_mandatory", "mandatoryRoute", "mandatory_route"]],
    [route, ["mandatory", "required", "failClosed"]],
  ];
  for (const [source, keys] of sources) {
    for (const key of keys) {
      const value = source?.[key];
      if (value !== undefined) {
        return !falsey(value);
      }
    }
  }
  return undefined;
}

function routeConfig(route) {
  const direct = route?.config;
  if (direct && typeof direct === "object") {
    return direct;
  }
  const serialized = firstDefined(route, ["configJson", "config_json"]);
  if (serialized && typeof serialized === "object") {
    return serialized;
  }
  if (typeof serialized === "string" && serialized.trim() !== "") {
    try {
      const parsed = JSON.parse(serialized);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function blockUdpIceConfigured(brand, route, options) {
  const config = routeConfig(route);
  const value =
    firstDefined(options, ["blockUdpIce", "block_udp_ice"]) ??
    firstDefined(brand, ["blockUdpIce", "block_udp_ice"]) ??
    firstDefined(brand?.config, ["blockUdpIce", "block_udp_ice"]) ??
    firstDefined(route, ["blockUdpIce", "block_udp_ice"]) ??
    firstDefined(config, ["blockUdpIce", "block_udp_ice"]);
  return truthy(value);
}

function proxyEndpoint(route) {
  const config = routeConfig(route);
  const host = firstDefined(route, ["host", "hostname", "server", "endpointHost"]) ?? firstDefined(config, ["host", "hostname", "server"]);
  const port = firstDefined(route, ["port", "serverPort", "server_port"]) ?? firstDefined(config, ["port", "serverPort", "server_port"]);
  const username = firstDefined(route, ["username", "user"]) ?? firstDefined(config, ["username", "user"]);
  const password = firstDefined(route, ["password", "pass"]) ?? firstDefined(config, ["password", "pass"]);
  const endpoint = {
    host: host == null ? null : String(host),
    port: typeof port === "number" && Number.isInteger(port) ? port : typeof port === "string" && /^\d+$/.test(port) ? Number(port) : null,
  };
  if (username != null) {
    endpoint.username = String(username);
  }
  if (password != null) {
    endpoint.password = String(password);
  }
  return endpoint;
}

function basePolicy(type, routeId) {
  const proxied = PROXIED_ROUTE_TYPES.includes(type);
  const tunneled = TUNNELED_ROUTE_TYPES.includes(type);
  const usesIsolationTunnel = proxied || tunneled;
  return {
    action: "block",
    type,
    routeId,
    proxied,
    tunneled,
    remoteDns: usesIsolationTunnel,
    disableHttp3: usesIsolationTunnel,
    blockCnameUncloaking: usesIsolationTunnel,
    blockUdpIce: false,
    mandatory: true,
    reason: null,
    proxy: null,
  };
}

function blockPolicy(type, routeId, reason, mandatory, blockUdpIce) {
  return {
    ...basePolicy(type, routeId),
    action: "block",
    reason,
    mandatory,
    remoteDns: true,
    disableHttp3: true,
    blockCnameUncloaking: true,
    blockUdpIce: true,
    block_udp_ice: true,
    proxy: null,
  };
}

function optionalDirectPolicy(reason) {
  return {
    ...basePolicy("direct", null),
    action: "direct",
    reason,
    mandatory: false,
    fallback: "direct",
    block_udp_ice: false,
  };
}

export function resolveRoutePolicy(brandOrRoute, routesOrOptions = {}, maybeOptions = {}) {
  const { brand, route, options } = normalizeResolveInput(brandOrRoute, routesOrOptions, maybeOptions);
  const type = route?.type ?? null;
  const routeId = route?.id == null ? null : String(route.id);
  const mandatorySetting = mandatoryFor(brand, route, options);
  const mandatory = mandatorySetting ?? true;
  const blockUdpIce = blockUdpIceConfigured(brand, route, options);

  if (!route) {
    if (mandatorySetting === true) {
      return blockPolicy(null, routeId, "missing-route", true, true);
    }
    return optionalDirectPolicy("no-route-configured");
  }
  if (route.missing === true) {
    if (mandatory) {
      return blockPolicy(null, routeId, "missing-route", true, true);
    }
    return optionalDirectPolicy("optional-missing-route");
  }
  if (!type) {
    return blockPolicy(null, routeId, "unsupported-route-type", true, true);
  }

  const health = healthOfRoute(route);
  if (health !== "up") {
    const reason = health === "missing" ? "missing-route" : `route-${health}`;
    if (mandatory || (health === "starting" && TUNNELED_ROUTE_TYPES.includes(type))) {
      return blockPolicy(type, routeId, reason, mandatory, blockUdpIce);
    }
    return optionalDirectPolicy(`optional-${reason}`);
  }

  const policy = basePolicy(type, routeId);
  policy.mandatory = mandatory;
  policy.blockUdpIce = (policy.proxied || policy.tunneled) && blockUdpIce;
  policy.block_udp_ice = policy.blockUdpIce;

  if (type === "direct") {
    policy.action = "direct";
    policy.reason = "direct-route";
    return policy;
  }

  if (policy.proxied) {
    policy.action = "proxy";
    policy.reason = "proxy-route";
    policy.proxy = {
      type,
      ...proxyEndpoint(route),
      remoteDns: true,
    };
    return policy;
  }

  policy.action = "tunnel";
  policy.reason = "tunnel-route";
  policy.tunnel = {
    type,
    interfaceName: firstDefined(route, ["interfaceName", "interface_name", "device", "interface"]) ?? null,
    remoteDns: true,
  };
  return policy;
}

export function routeStatus(policy) {
  if (policy.action === "block") {
    return policy.tunneled && policy.reason === "route-starting" ? "pending" : "blocked";
  }
  if (policy.action === "direct") {
    return policy.fallback === "direct" ? "fallback" : null;
  }
  return "connected";
}

export function resolveBrandRoutePolicy(brand, options = {}) {
  return resolveRoutePolicy(brand, options);
}

export function isRouteResolutionBlocked(policy) {
  return policy?.action === "block";
}
