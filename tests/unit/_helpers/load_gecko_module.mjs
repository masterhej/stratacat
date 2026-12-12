import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const BRANDBROWSER_ROOT = path.join(REPO_ROOT, "overlay/browser/components/brandbrowser");
const RESOURCE_PREFIX = "resource:///modules/brandbrowser/";

function splitTopLevelSpecifiers(raw) {
  return raw
    .split(",")
    .map(part => part.trim())
    .filter(Boolean);
}

function parseImportStatement(stmt) {
  const m = /^\s*import\s+([\s\S]+?)\s+from\s+["']([^"']+)["']\s*;?\s*$/u.exec(stmt);
  if (!m) {
    return null;
  }
  return { clause: m[1].trim(), specifier: m[2] };
}

function transformModuleSource(rawSource, resolveSpecifier) {
  const lines = rawSource.split("\n");
  const imports = [];
  const reExports = [];
  const bodyLines = [];
  let inMultiline = false;
  let multilineKind = "";
  let buf = "";

  for (const line of lines) {
    if (!inMultiline && /^\s*import\s+/u.test(line)) {
      buf = line;
      if (/from\s+["'][^"']+["']\s*;?\s*$/u.test(line)) {
        imports.push(buf);
        buf = "";
      } else {
        inMultiline = true;
        multilineKind = "import";
      }
      continue;
    }
    if (!inMultiline && /^\s*export\s+(\*|\{[\s\S]*)\s+from\s+["'][^"']+["']/u.test(line)) {
      reExports.push(line);
      continue;
    }
    if (!inMultiline && /^\s*export\s+\{[^}]*$/u.test(line)) {
      buf = line;
      inMultiline = true;
      multilineKind = "export";
      continue;
    }
    if (inMultiline) {
      buf += "\n" + line;
      if (multilineKind === "import" && /from\s+["'][^"']+["']\s*;?\s*$/u.test(line)) {
        imports.push(buf);
        inMultiline = false;
        multilineKind = "";
        buf = "";
      } else if (multilineKind === "export" && /\}\s*(?:from\s+["'][^"']+["'])?\s*;?\s*$/u.test(line)) {
        if (/\s+from\s+["'][^"']+["']/u.test(buf)) {
          reExports.push(buf);
        } else {
          reExports.push(buf);
        }
        inMultiline = false;
        multilineKind = "";
        buf = "";
      }
      continue;
    }
    if (/^\s*export\s+\{[^}]+\}\s*;?\s*$/u.test(line)) {
      reExports.push(line);
      continue;
    }
    bodyLines.push(line);
  }

  const preamble = [];
  const exportedBindings = new Map();

  for (const stmt of imports) {
    const parsed = parseImportStatement(stmt);
    if (!parsed) continue;
    const key = resolveSpecifier(parsed.specifier);
    if (parsed.clause.startsWith("{")) {
      const inner = parsed.clause.slice(1, -1);
      const destruct = splitTopLevelSpecifiers(inner)
        .map(s => s.replace(/\s+as\s+/u, ": "))
        .join(", ");
      preamble.push(`const { ${destruct} } = __require(${JSON.stringify(key)});`);
    } else if (parsed.clause.startsWith("* as ")) {
      const alias = parsed.clause.slice(5).trim();
      preamble.push(`const ${alias} = __require(${JSON.stringify(key)});`);
    } else {
      preamble.push(`const ${parsed.clause} = __require(${JSON.stringify(key)}).default ?? __require(${JSON.stringify(key)});`);
    }
  }

  const epilogue = [];
  for (const stmt of reExports) {
    const reFrom = /^\s*export\s+\{([\s\S]+?)\}\s+from\s+["']([^"']+)["']\s*;?\s*$/u.exec(stmt);
    if (reFrom) {
      const key = resolveSpecifier(reFrom[2]);
      for (const spec of splitTopLevelSpecifiers(reFrom[1])) {
        const parts = spec.split(/\s+as\s+/u).map(s => s.trim());
        const srcName = parts[0];
        const dstName = parts[1] ?? parts[0];
        epilogue.push(`__exports[${JSON.stringify(dstName)}] = __require(${JSON.stringify(key)})[${JSON.stringify(srcName)}];`);
      }
      continue;
    }
    const reStar = /^\s*export\s+\*\s+from\s+["']([^"']+)["']\s*;?\s*$/u.exec(stmt);
    if (reStar) {
      const key = resolveSpecifier(reStar[1]);
      epilogue.push(`Object.assign(__exports, __require(${JSON.stringify(key)}));`);
      continue;
    }
    const localExport = /^\s*export\s+\{([\s\S]+?)\}\s*;?\s*$/u.exec(stmt);
    if (localExport) {
      for (const spec of splitTopLevelSpecifiers(localExport[1])) {
        const parts = spec.split(/\s+as\s+/u).map(s => s.trim());
        exportedBindings.set(parts[1] ?? parts[0], parts[0]);
      }
    }
  }

  let body = bodyLines
    .join("\n")
    .replace(/^export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)/gmu, (m, name) => {
      exportedBindings.set(name, name);
      return m.replace(/^export\s+/u, "");
    })
    .replace(/^export\s+class\s+([A-Za-z0-9_$]+)/gmu, (_, name) => {
      exportedBindings.set(name, name);
      return `class ${name}`;
    })
    .replace(/^export\s+(const|let|var)\s+([A-Za-z0-9_$]+)/gmu, (_, kw, name) => {
      exportedBindings.set(name, name);
      return `${kw} ${name}`;
    });

  for (const [exportName, localName] of exportedBindings) {
    epilogue.push(`__exports[${JSON.stringify(exportName)}] = ${localName};`);
  }

  return `"use strict";\n${preamble.join("\n")}\n${body}\n${epilogue.join("\n")}\nreturn __exports;\n`;
}

/**
 * Load a Gecko `.sys.mjs` or `.mjs` module inside an isolated Node vm context,
 * automatically resolving `resource:///modules/brandbrowser/...` and relative `./...`
 * submodules while honoring explicit `mocks` overrides.
 */
export function createGeckoModuleLoader({ mocks = {}, globals = {} } = {}) {
  const defaultMocks = {
    "resource://gre/modules/Timer.sys.mjs": {
      setTimeout: globals.setTimeout ?? setTimeout,
      clearTimeout: globals.clearTimeout ?? clearTimeout,
      setInterval: globals.setInterval ?? setInterval,
      clearInterval: globals.clearInterval ?? clearInterval,
    },
    "resource://gre/modules/FileUtils.sys.mjs": {
      FileUtils: globals.FileUtils ?? {},
    },
    ...mocks,
  };
  const cache = new Map();
  const baseGlobals = {
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    structuredClone,
    crypto: globalThis.crypto,
    Uint8Array,
    Int32Array,
    ArrayBuffer,
    DataView,
    Map,
    Set,
    WeakMap,
    WeakSet,
    WeakRef,
    FinalizationRegistry,
    Date,
    Math,
    JSON,
    Promise,
    Error,
    TypeError,
    RangeError,
    RegExp,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Symbol,
    btoa: globalThis.btoa,
    atob: globalThis.atob,
    ...globals,
  };

  function resolveToKey(specifier, fromAbsPath) {
    if (Object.hasOwn(defaultMocks, specifier)) {
      return specifier;
    }
    if (specifier.startsWith(RESOURCE_PREFIX)) {
      const rel = specifier.slice(RESOURCE_PREFIX.length);
      return path.resolve(BRANDBROWSER_ROOT, rel);
    }
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      const resolved = path.resolve(path.dirname(fromAbsPath), specifier);
      if (resolved.startsWith(BRANDBROWSER_ROOT + path.sep)) {
        const resUri = RESOURCE_PREFIX + path.relative(BRANDBROWSER_ROOT, resolved).split(path.sep).join("/");
        if (Object.hasOwn(defaultMocks, resUri)) {
          return resUri;
        }
      }
      return resolved;
    }
    return specifier;
  }

  function loadByKey(key) {
    if (Object.hasOwn(defaultMocks, key)) {
      return defaultMocks[key];
    }
    if (cache.has(key)) {
      return cache.get(key);
    }
    if (!fs.existsSync(key)) {
      throw new Error(`loadGeckoModule: unmocked or missing module ${key}`);
    }
    const raw = fs.readFileSync(key, "utf8");
    const exportsObj = {};
    cache.set(key, exportsObj);
    const wrapped = transformModuleSource(raw, spec => resolveToKey(spec, key));
    const sandbox = {
      ...baseGlobals,
      __require: depKey => loadByKey(depKey),
      __exports: exportsObj,
    };
    sandbox.globalThis = sandbox;
    const context = vm.createContext(sandbox);
    const fn = vm.runInContext(`(function(__require, __exports) {\n${wrapped}\n})`, context, {
      filename: key,
    });
    fn(depKey => loadByKey(depKey), exportsObj);
    return exportsObj;
  }

  return {
    load(relOrAbsPath) {
      const abs = path.isAbsolute(relOrAbsPath)
        ? relOrAbsPath
        : path.resolve(REPO_ROOT, relOrAbsPath);
      return loadByKey(abs);
    },
    cache,
  };
}

export function loadGeckoModule(relOrAbsPath, mocks = {}, globals = {}) {
  return createGeckoModuleLoader({ mocks, globals }).load(relOrAbsPath);
}
