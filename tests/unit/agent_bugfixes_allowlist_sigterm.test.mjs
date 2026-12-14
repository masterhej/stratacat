import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createGeckoModuleLoader, loadGeckoModule } from "./_helpers/load_gecko_module.mjs";

const root = "overlay/browser/components/brandbrowser/";
const resource = "resource:///modules/brandbrowser/";
const blocked = "*.httpbin.org";
const reason = 'Wildcard base domain "httpbin.org" is a public suffix (Public Suffix List); use an exact origin such as "https://httpbin.org" instead';

function policyHarness() {
  const loader = createGeckoModuleLoader({
    globals: {
      ChromeUtils: { defineESModuleGetters() {} },
      Services: {
        eTLD: {
          getPublicSuffixFromHost: host => host === "httpbin.org" ? host : host.split(".").at(-1),
        },
      },
    },
    mocks: {
      "resource://gre/modules/Sqlite.sys.mjs": {},
      [resource + "BrandFileGuard.sys.mjs"]: {},
      [resource + "BrandRouter.sys.mjs"]: {},
      [resource + "agent/BrandAgentStorageIO.sys.mjs"]: {},
      [resource + "agent/BrandAgentCookiePersistence.sys.mjs"]: {},
    },
  });
  const { BrandCatalog: catalog } = loader.load(root + "BrandCatalog.sys.mjs");
  const { BrandAgentAdmin: admin } = loader.load(root + "BrandAgentAdmin.sys.mjs");
  const { BrandAgentPolicyEnforcer, validateRequestedOriginPatterns } =
    loader.load(root + "agent/BrandAgentPolicyEnforcer.sys.mjs");
  const brand = {
    uuid: "12345678-1234-1234-1234-123456789abc",
    name: "Café Shop",
    allowedOrigins: [],
    frameOrigins: [],
  };
  brand.slug = brand.uuid;
  catalog._brandCache.set(brand.uuid, brand);
  catalog.init = async () => {};
  const writes = [];
  catalog._db = { execute: async (sql, args) => writes.push({ sql, args }) };
  catalog._refresh = async () => {};
  return {
    catalog, admin, brand, writes, validateRequestedOriginPatterns,
    enforcer: new BrandAgentPolicyEnforcer({ catalog }),
    protocol: loader.load(root + "core/BrandAgentProtocol.mjs"),
  };
}

function rejectsSuffix(field) {
  return error => {
    assert.equal(error.agentCode, "invalid_params");
    assert.equal(error.rpcCode, -32602);
    assert.ok(error.message.includes(blocked));
    assert.ok(error.message.includes(reason));
    if (field) {
      assert.equal(error.agentData.field, field);
    }
    const [invalid] = error.agentData.invalid;
    assert.equal(invalid.pattern, blocked);
    assert.equal(invalid.reason, reason);
    assert.equal(invalid.code, "public_suffix");
    return true;
  };
}

test("PSL validation explains Gecko and static suffix rejections and preserves legacy parsing", () => {
  const { protocol } = policyHarness();
  const result = protocol.validateOriginPattern(blocked);
  assert.equal(result.ok, false);
  assert.equal(result.reason, reason);
  assert.equal(protocol.parseOriginPattern(blocked), null);
  assert.equal(protocol.normalizeOriginPattern(blocked), null);
  for (const pattern of ["*.co.uk", "https://*.github.io", "https://*.httpbin.org"]) {
    assert.equal(protocol.validateOriginPattern(pattern).code, "public_suffix");
  }
  const mixed = ["*.EXAMPLE.com", blocked, "*.example.com", "example.org", "https://example.org/page"];
  const validation = protocol.validateOriginPatterns(mixed);
  assert.equal(validation.ok, false);
  assert.deepEqual([...validation.patterns], ["*.example.com"]);
  assert.deepEqual([...protocol.normalizeOriginPatterns(mixed)], ["*.example.com"]);
  assert.deepEqual(Array.from(validation.invalid, entry => entry.code),
    ["public_suffix", "missing_scheme", "invalid_path_prefix"]);
  assert.match(validation.invalid[1].reason, /http:\/\/.*https:\/\//);
  const valid = protocol.validateOriginPatterns(["*.example.com", "https://*.EXAMPLE.com:443/", "https://httpbin.org"]);
  assert.equal(valid.ok, true);
  assert.deepEqual([...valid.patterns], ["*.example.com", "https://*.example.com", "https://httpbin.org"]);
});

test("admin rejects invalid policy aliases before creating or editing a row", async () => {
  const { admin, catalog, brand, writes } = policyHarness();
  catalog.createBrand = catalog.updateBrand = async () => {
    writes.push("brand");
    return brand;
  };
  for (const field of ["navigate_allow", "allowedOrigins", "frame_allow", "frameOrigins"]) {
    const agent = { [field]: ["*.example.com", blocked] };
    await assert.rejects(admin.createBrand({ name: "New", agent }), rejectsSuffix(field));
    await assert.rejects(admin.updateBrand({
      brand: brand.uuid, patch: { name: "Changed", agent },
    }), rejectsSuffix(field));
  }
  assert.deepEqual(writes, []);
  await admin.createBrand({
    name: brand.name,
    agent: { navigate_allow: ["*.example.com"], frameOrigins: ["https://*.EXAMPLE.com"] },
  });
  assert.equal(writes[0], "brand");
  assert.deepEqual(JSON.parse(writes[1].args.origins), ["*.example.com"]);
  assert.deepEqual(JSON.parse(writes[1].args.policyJson).frameOrigins, ["https://*.example.com"]);
});

test("catalog validates both aliases before saving either list", async () => {
  const { catalog, brand, writes } = policyHarness();
  for (const field of ["navigate_allow", "allowedOrigins", "frame_allow", "frameOrigins"]) {
    const policy = { allowedOrigins: [], frameOrigins: [], [field]: [blocked] };
    await assert.rejects(catalog.setBrandAgentPolicy(brand.uuid, policy), rejectsSuffix(field));
    await assert.rejects(catalog._save(policy, brand.uuid), rejectsSuffix(field));
  }
  assert.deepEqual(writes, []);
});

test("policy mutations resolve UUID, display name and slugs and report the rejected pattern", async () => {
  const { brand, enforcer, validateRequestedOriginPatterns, writes } = policyHarness();
  const add = (key, pattern) => enforcer.modifyBrandPolicyOrigin("add",
    { brand: key, pattern }, { authScope: "management" });
  for (const key of [brand.uuid, " CAFÉ SHOP ", "cafe-shop"]) {
    await assert.rejects(add(key, blocked), rejectsSuffix());
  }
  brand.slug = "my-shop";
  await assert.rejects(add("MY-SHOP", blocked), rejectsSuffix());
  assert.throws(() => validateRequestedOriginPatterns(["*"], [blocked]), rejectsSuffix());
  assert.deepEqual(writes, []);
  for (const pattern of ["*.example.com", "https://*.example.com"]) {
    const result = await add("my-shop", pattern);
    assert.equal(result.brand_uuid, brand.uuid);
    assert.deepEqual([...result.navigate_allow], [pattern]);
  }
});

const files = ["agent.json", "agent.sock", "agent-management.token"];

function serverHarness({ failRemove = false, failSessions = false, pending = null } = {}) {
  const events = [];
  const observers = new Map();
  const { BrandAgentServer: server } = loadGeckoModule(root + "BrandAgentServer.sys.mjs", {
    [resource + "BrandAgentManager.sys.mjs"]: {
      BrandAgentManager: {
        async stopAllSessions() {
          events.push("sessions");
          if (failSessions) throw new Error("session shutdown failed");
        },
      },
    },
    [resource + "BrandAgentAudit.sys.mjs"]: { BrandAgentAudit: { async shutdown() {} } },
  }, {
    ChromeUtils: { generateQI: () => () => {} },
    Services: {
      env: { get: () => "" },
      prefs: { addObserver() {}, removeObserver() {}, getBoolPref: () => false },
      obs: {
        addObserver: (observer, topic) => observers.set(topic, observer),
        removeObserver: (observer, topic) => {
          assert.equal(observers.get(topic), observer);
          observers.delete(topic);
        },
      },
    },
    IOUtils: {
      async remove(path) {
        if (failRemove) throw new Error("IOUtils unavailable");
        if (pending) await pending;
        events.push("async " + path);
      },
    },
    FileUtils: {
      File: class {
        constructor(path) { this.path = path; }
        remove(recursive) {
          assert.equal(recursive, false);
          events.push("sync " + this.path);
        }
      },
    },
  });
  function listen() {
    server._listening = { close: () => events.push("listener") };
    server._clients.add({ close: () => events.push("client") });
    [server._discoveryFile, server._socketFile, server._managementTokenFile] = files;
  }
  return { server, events, observers, listen };
}

test("listener teardown unlinks runtime files before a failed session stop, including IOUtils fallback", async () => {
  for (const failRemove of [false, true]) {
    const { server, events, listen } = serverHarness({ failRemove, failSessions: true });
    listen();
    const stopping = server._stop();
    assert.deepEqual([server.discoveryPath, server.socketPath, server.managementTokenPath], [null, null, null]);
    await assert.rejects(stopping, /session shutdown failed/);
    const mode = failRemove ? "sync " : "async ";
    assert.deepEqual(events, ["listener", "client", ...files.map(path => mode + path), "sessions"]);
  }
});

test("late observers unlink synchronously and shutdown unregisters all topics after quit is granted", async () => {
  for (const topic of ["quit-application", "xpcom-shutdown"]) {
    const { server, events, observers, listen } = serverHarness();
    await server.init();
    listen();
    observers.get("quit-application-granted").observe(null, "quit-application-granted");
    observers.get(topic).observe(null, topic);
    assert.deepEqual(events, files.map(path => "sync " + path));
    await server.shutdown();
    assert.equal(observers.size, 0);
    assert.deepEqual(events.slice(3), ["listener", "client", "sessions"]);
  }
});

test("explicit shutdown removes active paths even when listener synchronization is blocked", async () => {
  const { server, events, observers, listen } = serverHarness();
  await server.init();
  listen();
  const pending = Promise.withResolvers();
  server._syncPromise = pending.promise;
  const shutdown = server.shutdown();
  assert.equal(observers.size, 0);
  assert.deepEqual(events, files.map(path => "sync " + path));
  pending.resolve();
  await shutdown;
  assert.deepEqual(events.slice(3), ["listener", "client", "sessions"]);
});

test("shutdown observers can still see paths during an outstanding IOUtils removal", async () => {
  const pending = Promise.withResolvers();
  const { server, events, listen } = serverHarness({ pending: pending.promise });
  listen();
  const stopping = server._stop();
  server.observe(null, "quit-application");
  assert.deepEqual(events, ["listener", "client", ...files.map(path => "sync " + path)]);
  pending.resolve();
  await stopping;
});

test("GTK SIGTERM fix follows the startup patch in the series", () => {
  const series = readFileSync(new URL("../../patches/series", import.meta.url), "utf8");
  assert.match(series, /0030-startup-session-restore\.patch\n0031-sigterm-graceful-shutdown\.patch\n[\s\S]*# --- Upstream Mozilla Security Backports/);
  const patch = readFileSync(new URL("../../patches/0031-sigterm-graceful-shutdown.patch", import.meta.url), "utf8");
  assert.ok(patch.includes("+++ b/widget/gtk/nsAppShell.cpp"));
});
