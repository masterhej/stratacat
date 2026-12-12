import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import * as protocol from "../../overlay/browser/components/brandbrowser/core/BrandAgentProtocol.mjs";
import * as authLogic from "../../overlay/browser/components/brandbrowser/core/BrandAgentAuthLogic.mjs";

const component = new URL("../../overlay/browser/components/brandbrowser/", import.meta.url);

function loadGeckoModule(name, globals) {
  const url = new URL(name + ".sys.mjs", component);
  const source = readFileSync(url, "utf8")
    .replace(/^import[\s\S]*?from "[^"]+";\n/gm, "")
    .replace(/^export /gm, "");
  return vm.runInNewContext(source + "\n" + name, {
    TextEncoder,
    ChromeUtils: { generateQI: () => () => {} },
    ...globals,
  }, { filename: url.pathname });
}

function loadGeckoModuleExports(name, globals, names) {
  const url = new URL(name + ".sys.mjs", component);
  const source = readFileSync(url, "utf8")
    .replace(/^import[\s\S]*?from "[^"]+";\n/gm, "")
    .replace(/^export /gm, "");
  return vm.runInNewContext(source + "\n({" + names.join(", ") + "})", {
    TextEncoder,
    ChromeUtils: { generateQI: () => () => {} },
    ...globals,
  }, { filename: url.pathname });
}

function serverFixture(platform) {
  const windows = platform === "WINNT";
  const paths = windows ? win32 : posix;
  const profileDir = windows ? "C:\\Users\\test\\profile" : "/Users/test/profile";
  const localAppData = "C:\\Users\\test\\AppData\\Local";
  const calls = [];
  const files = new Map();
  const socket = {
    port: 43123,
    init(...args) { calls.push(["tcp", ...args]); },
    initWithFilename(file, mode, backlog) { calls.push(["unix", file.path, mode, backlog]); },
    asyncListen() {},
    close() { calls.push(["close"]); },
  };
  class File {
    constructor(path) { this.path = path; }
    isDirectory() { return true; }
    isSymlink() { return this.path === "/tmp"; }
  }
  const manager = {
    async init() {},
    async stopAllSessions() {},
  };
  const server = loadGeckoModule("BrandAgentServer", {
    ...protocol,
    ...authLogic,
    crypto: webcrypto,
    console: { info() {}, error() {} },
    BrandAgentManager: manager,
    BrandAgentAudit: { init: async () => {}, append() {}, query: async () => [], shutdown: async () => {} },
    FileUtils: { File },
    Ci: {},
    Cc: { "@mozilla.org/network/server-socket;1": { createInstance: () => socket } },
    Services: {
      appinfo: { OS: platform, processID: 12345 },
      env: { get: key => key === "LOCALAPPDATA" ? localAppData : key === "UID" ? "501" : "" },
      prefs: {
        getBoolPref: (_k, d) => d,
        getStringPref: (_k, d) => d,
        getIntPref: (_k, d) => d,
      },
    },
    PathUtils: {
      profileDir,
      join: paths.join,
      filename: paths.basename,
      parent: paths.dirname,
      isAbsolute: paths.isAbsolute,
    },
    IOUtils: {
      async exists() { return true; },
      async stat(p) {
        const modes = new Map([
          ["/private", 0o755],
          ["/private/tmp", 0o1777],
          ["/private/tmp/bb-501", 0o700],
          ["/tmp", 0o1755],
        ]);
        return { type: "directory", permissions: modes.get(p) ?? 0o700 };
      },
      async makeDirectory() {},
      async createUniqueFile(dir, prefix) { return paths.join(dir, prefix + "temp"); },
      async writeUTF8(path, data) { files.set(path, data); },
      async setPermissions() {},
      async move(from, to) { files.set(to, files.get(from)); files.delete(from); },
      async remove(path) { calls.push(["remove", path]); files.delete(path); },
    },
  });
  server._profileHash = () => "12345678abcdef";
  return { server, socket, manager, calls, files, profileDir, localAppData };
}

test("macOS socket layout preserves the byte budget and uses the real temporary directory", () => {
  const options = { uid: 501, profileHash: "abcd1234", pid: 12345 };
  assert.equal(protocol.computeAgentSocketLayout(options).directory, "/tmp/bb-501");
  assert.equal(protocol.computeAgentSocketLayout({ ...options, platform: "Darwin" }).directory,
    "/private/tmp/bb-501");
  const short = protocol.computeAgentSocketLayout({
    ...options, platform: "Darwin", runtimeDir: "/private/var/run/user",
  });
  assert.equal(short.directory, "/private/var/run/user/bb");
  const long = protocol.computeAgentSocketLayout({
    ...options, platform: "Darwin", runtimeDir: "/" + "é".repeat(64),
  });
  assert.equal(long.directory, "/private/tmp/bb-501");
  assert.ok(Buffer.byteLength(long.socketPath) <= 103);
});

test("macOS verifies native IOUtils stat modes without Subprocess and unwinds a partially bound Unix socket", async () => {
  const { server, socket, calls, files } = serverFixture("Darwin");
  const socketPath = "/private/tmp/bb-501/12345678-12345.sock";
  await assert.rejects(server._verifyDirectory("/tmp", 501, false, 20), /Unsafe agent socket directory/);
  socket.initWithFilename = (file, mode) => {
    assert.equal(file.path, socketPath);
    assert.equal(mode, 0o600);
    files.set(file.path, "");
    throw new Error("bind failed");
  };
  await assert.rejects(server._start(), /bind failed/);
  assert.equal(server.listening, false);
  assert.equal(server.socketPath, null);
  assert.equal(server.authToken, "");
  assert.deepEqual(calls.slice(-2), [["close"], ["remove", socketPath]]);
  assert.equal(files.size, 0);
});

test("Windows publishes IPv4 loopback discovery and removes it even when shutdown fails", async () => {
  const { server, manager, calls, files, profileDir, localAppData } = serverFixture("WINNT");
  server._readSystemCommand = async () => assert.fail("Windows used a POSIX system command");
  await server._start();
  assert.deepEqual(calls, [
    ["remove", win32.join(profileDir, "agent-management.token")],
    ["tcp", 0, true, -1],
    ["remove", win32.join(localAppData, "bb", ".12345678-12345.json.temp")],
  ]);
  const discoveryPath = win32.join(localAppData, "bb", "12345678-12345.json");
  assert.equal(server.discoveryPath, discoveryPath);
  assert.equal(server.socketPath, null);
  const record = JSON.parse(files.get(discoveryPath));
  assert.equal(record.version, 1);
  assert.equal(record.transport, "tcp");
  assert.equal(record.endpoint, "127.0.0.1:43123");
  assert.equal(record.socket_path, "");
  assert.equal(record.profile_name, "profile");
  assert.equal(record.profile_dir, profileDir);
  assert.equal(record.pid, 12345);
  assert.equal(record.auth_token, server.authToken);
  assert.match(record.auth_token, /^[0-9a-f]{64}$/u);

  manager.stopAllSessions = async () => { throw new Error("session cleanup failed"); };
  await assert.rejects(server._stop(), /session cleanup failed/);
  assert.deepEqual(calls.slice(-2), [["close"], ["remove", discoveryPath]]);
  assert.equal(server.discoveryPath, null);
  assert.equal(server.authToken, "");
  assert.equal(files.size, 0);
});

test("Windows broker accepts Windows staging directories and resolves executable names", async () => {
  const profileDir = "C:\\Users\\test\\profile";
  const binaryDir = "C:\\Program Files\\Stratacat";
  const installed = new Set(["brandbrowser-agent.exe"]);
  class File {
    constructor(path) { this.path = path; }
    clone() { return new File(this.path); }
    append(name) { this.path = win32.join(this.path, name); }
    exists() { return installed.has(win32.basename(this.path)); }
    isDirectory() { return true; }
    isSymlink() { return false; }
    get permissions() { assert.fail("Windows used POSIX permissions"); }
  }
  const broker = loadGeckoModule("BrandAgentFileBroker", {
    FileUtils: { File },
    Ci: {},
    Services: {
      appinfo: { OS: "WINNT" },
      dirsvc: { get: () => new File(binaryDir) },
      env: { get: () => "" },
      obs: { addObserver() {} },
    },
    PathUtils: { profileDir, join: win32.join, isAbsolute: win32.isAbsolute },
    IOUtils: { async makeDirectory() {}, async getChildren() { return []; } },
  });
  await broker.init();
  assert.equal(broker.agentBinaryFile().path, win32.join(binaryDir, "brandbrowser-agent.exe"));
  installed.add("stratacat-agent.exe");
  assert.equal(broker.agentBinaryFile().path, win32.join(binaryDir, "stratacat-agent.exe"));
  const root = win32.join(broker.stagingRoot, "asset");
  assert.equal(broker._validateStagedPaths([win32.join(root, "file.txt")], root), true);
  assert.equal(broker._validateStagedPaths([root + "-other\\file.txt"], root), false);
  assert.equal(broker._validateStagedPaths(["relative\\file.txt"]), false);
});


test("classifyStageFileError maps helper stderr to every typed agent code", () => {
  const { classifyStageFileError } = loadGeckoModuleExports(
    "BrandAgentFileBroker",
    {},
    ["classifyStageFileError"],
  );
  const uploadRoot = "/profile/brand-files/brand/upload_root";
  for (const [stderr, agentCode] of [
    ["stat /profile/brand-files/brand/upload_root: no such file or directory", "upload_root_missing"],
    ["candidate path is outside the upload root", "path_outside_root"],
    ["file must be beneath the upload root", "path_outside_root"],
    ["openat2: invalid cross-device link", "path_outside_root"],
    ["refusing symbolic link while staging", "symlink_rejected"],
    ["open /profile/brand-files/brand/upload_root/missing.txt: no such file or directory", "not_found"],
    ["file size exceeds max-bytes", "too_large"],
    ["unexpected copy failure", "stage_failed"],
    ["stage-file: path_outside_root: parent traversal", "path_outside_root"],
  ]) {
    const classified = classifyStageFileError(2, stderr, uploadRoot);
    assert.equal(classified.agentCode, agentCode, stderr);
    assert.equal(classified.data.upload_root, uploadRoot);
    assert.equal(classified.data.stderr, stderr);
    assert.match(classified.message, /stage-file/);
  }
});

test("stageFile pipes stderr and rejects with typed agent details", async () => {
  const binaryPath = "/bin/stratacat-agent";
  const directories = new Set(["/profile"]);
  const modes = new Map();
  const madeDirectories = [];
  let subprocessOptions;
  class FakeFile {
    constructor(path) {
      this.path = path;
    }
    clone() {
      return new FakeFile(this.path);
    }
    append(name) {
      this.path = posix.join(this.path, name);
    }
    exists() {
      return this.path === binaryPath || directories.has(this.path);
    }
    isFile() {
      return this.path === binaryPath;
    }
    isDirectory() {
      return directories.has(this.path);
    }
    isSymlink() {
      return false;
    }
    normalize() {}
    get permissions() {
      return modes.get(this.path) ?? 0o700;
    }
    set permissions(mode) {
      modes.set(this.path, mode);
    }
  }
  function stream(text) {
    let pending = text;
    return {
      async readString() {
        const chunk = pending;
        pending = "";
        return chunk;
      },
    };
  }
  const stderr = "candidate path is outside the upload root\n";
  const brokerModule = loadGeckoModuleExports("BrandAgentFileBroker", {
    FileUtils: { File: FakeFile },
    Ci: {},
    console: { error() {} },
    setTimeout,
    clearTimeout,
    Services: {
      appinfo: { OS: "Linux" },
      env: { get: name => name === "STRATACAT_AGENT_BIN" ? binaryPath : "" },
      obs: { addObserver() {} },
    },
    PathUtils: {
      profileDir: "/profile",
      join: posix.join,
      filename: posix.basename,
      parent: posix.dirname,
      isAbsolute: posix.isAbsolute,
    },
    IOUtils: {
      async makeDirectory(path, options) {
        madeDirectories.push([path, options]);
        directories.add(path);
        modes.set(path, options.permissions);
      },
      async stat(path) {
        return { permissions: modes.get(path) ?? 0o700 };
      },
      async createUniqueDirectory(root, prefix, mode) {
        const path = posix.join(root, prefix + "1");
        directories.add(path);
        modes.set(path, mode);
        return path;
      },
      async getChildren() {
        return [];
      },
      async remove() {},
    },
    Subprocess: {
      async call(options) {
        subprocessOptions = options;
        return {
          stdout: stream(""),
          stderr: stream(stderr),
          async wait() {
            return { exitCode: 2 };
          },
          async kill() {},
        };
      },
    },
  }, ["BrandAgentFileBroker", "classifyStageFileError"]);
  const broker = brokerModule.BrandAgentFileBroker;
  broker.removeAsset = async () => {};
  const uploadRoot = "/profile/brand-files/brand/upload_root";
  const error = await broker.stageFile(
    { id: "session", uploadRoot },
    "/outside/file.txt",
  ).then(() => null, reason => reason);
  assert.ok(error);
  assert.match(error.message, /stage-file/);
  assert.equal(error.agentCode, "path_outside_root");
  assert.equal(error.agentData.upload_root, uploadRoot);
  assert.equal(error.agentData.stderr, stderr);
  assert.equal(subprocessOptions.stderr, "pipe");
  assert.equal(madeDirectories[0][0], uploadRoot);
  assert.equal(madeDirectories[0][1].createAncestors, true);
  assert.equal(madeDirectories[0][1].ignoreExisting, true);
  assert.equal(madeDirectories[0][1].permissions, 0o700);
});

test("BrandTunnelManager ignores non-HTTP notification subjects before QueryInterface", () => {
  class nsIHttpChannel {}
  const proxyService = {
    registerChannelFilter() {},
    newProxyInfoWithAuth() {},
  };
  const tunnel = loadGeckoModule("BrandTunnelManager", {
    ChromeUtils: {
      defineESModuleGetters() {},
      generateQI: () => () => {},
    },
    Services: {
      pps: proxyService,
      obs: { addObserver() {}, enumerateObservers: () => [] },
    },
    Ci: {
      nsIHttpChannel,
      nsIProxyInfo: { TRANSPARENT_PROXY_RESOLVES_HOST: 1 },
      nsIWebSocketChannel: { CLOSE_GOING_AWAY: 1001 },
    },
    console,
  });
  let queried = false;
  const foreign = {
    QueryInterface() {
      queried = true;
      throw new Error("NS_NOINTERFACE");
    },
  };
  tunnel.observe(foreign, "http-on-opening-request");
  assert.equal(queried, false);

  const channel = new nsIHttpChannel();
  channel.QueryInterface = iface => {
    assert.equal(iface, nsIHttpChannel);
    queried = true;
    return channel;
  };
  tunnel.observe(channel, "http-on-opening-request");
  assert.equal(queried, true);
});

test("BrandAgentChild skips helper instantiation and content policy registration on non-agent pages", () => {
  let policyRegistered = false;
  let helperImported = false;
  const actorUrl = new URL("actors/BrandAgentChild.sys.mjs", component);
  const raw = readFileSync(actorUrl, "utf8");
  const stripped = raw
    .replace(/^import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^export\s+\{[^}]*\};?\s*$/gm, "")
    .replace(/^export\s+class\s+/m, "class ");
  const sandbox = {
    JSWindowActorChild: class {},
    BrandAgentChildRefStore: class { constructor() { helperImported = true; } },
    BrandAgentChildConsoleObserver: class { constructor() { helperImported = true; } },
    BrandAgentChildDomSnapshotAndExtract: class { constructor() { helperImported = true; } },
    BrandAgentChildInputSynthesizer: class { constructor() { helperImported = true; } },
    BrandAgentChildEvalAndSecrets: class { constructor() { helperImported = true; } },
    numberOrZero: value => (Number.isFinite(Number(value ?? 0)) ? Number(value ?? 0) : 0),
    ChromeUtils: { generateQI: () => () => {} },
    Components: {
      ID: id => id,
      manager: { QueryInterface: () => ({ registerFactory() { policyRegistered = true; } }) },
    },
    Cc: { "@mozilla.org/categorymanager;1": { getService: () => ({ addCategoryEntry() { policyRegistered = true; } }) } },
    Ci: { nsIComponentRegistrar: {}, nsICategoryManager: {}, nsIContentPolicy: { ACCEPT: 1, REJECT_OTHER: -4 } },
    Services: { cpmm: { sharedData: { get: () => null } } },
    setTimeout,
    clearTimeout,
    console,
  };
  const BrandAgentChild = vm.runInNewContext(`${stripped}\nBrandAgentChild;`, sandbox, { filename: actorUrl.pathname });
  const child = new BrandAgentChild();
  child.browsingContext = { id: 10, top: { id: 10, agentJobOwnerId: 0 } };
  child.handleEvent({ type: "DOMWindowCreated" });
  child.handleEvent({ type: "DOMContentLoaded" });
  assert.equal(helperImported, false);
  assert.equal(policyRegistered, false);
  child.didDestroy();
  assert.equal(helperImported, false);
});
