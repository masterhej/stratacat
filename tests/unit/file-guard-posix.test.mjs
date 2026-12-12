import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import {
  detectCrossBrandFile,
  isAbsolutePathString,
  isPathInside,
  normalizePathString,
  resolvePickerDirectoryDetailed,
  slugifyBrandName,
} from "../../overlay/browser/components/brandbrowser/core/BrandFileGuardLogic.mjs";

const current = { id: "current", uploadRoot: "/current" };
const other = { id: "other", downloadRoot: "/other" };

test("null options use the default POSIX path and slug rules", () => {
  const path = "/other/..\\public";
  assert.equal(normalizePathString(path, null), path);
  assert.equal(isAbsolutePathString("C:\\other", null), false);
  assert.equal(isPathInside(path, "/other", null), true);
  assert.equal(isPathInside(path, "/Other", null), false);
  assert.equal(slugifyBrandName("My Brand", null), "my-brand");
});

test("POSIX containment preserves literal backslashes next to parent segments", () => {
  for (const path of ["/other/..\\public", "/other/\\..\\..\\public", "/other/dir\\.."]) {
    assert.equal(normalizePathString(path), path);
    assert.equal(isPathInside(path, other.downloadRoot), true);
    const [match] = detectCrossBrandFile(path, current, { brands: [other] });
    assert.equal(match.filePath, path);
    assert.equal(match.canonicalPath, path);
    assert.equal(match.brandId, other.id);
  }
  assert.equal(isPathInside("/other\\sibling/file", other.downloadRoot), false);
  assert.equal(normalizePathString("/other/x\\y/../z"), "/other/z");
});

test("POSIX brand roots and picker directories can contain literal backslashes", () => {
  const brand = { ...other, downloadRoot: "/vol/other\\private" };
  const path = brand.downloadRoot + "/docs";
  const result = resolvePickerDirectoryDetailed({ ...current, lastDir: path }, {
    brands: [brand],
    caseSensitive: false,
  });
  assert.equal(result.directory, current.uploadRoot);
  assert.equal(result.rejected[0].conflictRoot, brand.downloadRoot);
  assert.equal(resolvePickerDirectoryDetailed({ ...current, lastDir: "/vol/other/private" }, {
    brands: [brand],
  }).source, "lastDir");
});

test("canonical parent lookup preserves POSIX ancestor names and missing tails", () => {
  const link = "/current/link\\name";
  const tail = "/new\\dir/..\\public";
  const options = {
    brands: [other],
    realpathFn(path) {
      if (path === link) {
        return other.downloadRoot;
      }
      throw new Error("unresolved");
    },
  };
  const [match] = detectCrossBrandFile(link + tail, current, options);
  assert.equal(match.canonicalPath, other.downloadRoot + tail);
  assert.equal(match.matchedRoots[0].lexicalMatch, false);
  assert.equal(match.matchedRoots[0].canonicalMatch, true);
});

test("drive and UNC paths require Windows semantics", () => {
  for (const path of ["C:\\other\\dir", "\\\\server\\share\\dir"]) {
    assert.equal(isAbsolutePathString(path), false);
    assert.equal(isAbsolutePathString(path, { win32: true }), true);
  }
  const brand = { ...other, downloadRoot: "C:\\Other" };
  const [match] = detectCrossBrandFile("c:\\other\\dir\\..\\file", current, {
    win32: true,
    brands: [brand],
  });
  assert.equal(match.brandId, other.id);
  assert.equal(match.filePath, "c:/other/file");
});


function loadFileGuard(globals) {
  const url = new URL(
    "../../overlay/browser/components/brandbrowser/BrandFileGuard.sys.mjs",
    import.meta.url,
  );
  const source = readFileSync(url, "utf8")
    .replace(/^import\s+[\s\S]*?from\s+"[^"]+";\n/gm, "")
    .replace(/^export\s+/gm, "");
  return vm.runInNewContext(
    source + "\n({ ensureBrandRoots, ensureBrandUploadRoot, ensureBrandDownloadRoot })",
    {
      ChromeUtils: { generateQI: () => () => {} },
      console,
      ...globals,
    },
    { filename: url.pathname },
  );
}

test("async brand root helpers create private upload and download roots", async () => {
  const directories = new Set();
  const modes = new Map();
  const calls = [];
  class FakeFile {
    constructor(path) {
      this.path = path;
    }
    exists() {
      return directories.has(this.path);
    }
    isDirectory() {
      return directories.has(this.path);
    }
    isSymlink() {
      return false;
    }
    get permissions() {
      return modes.get(this.path);
    }
    set permissions(mode) {
      modes.set(this.path, mode);
    }
  }
  const io = {
    async makeDirectory(path, options) {
      calls.push([path, options]);
      if (!directories.has(path)) {
        directories.add(path);
        modes.set(path, options.permissions);
      }
    },
    async stat(path) {
      return { permissions: modes.get(path) };
    },
  };
  const catalog = {
    getCachedBrand: () => null,
    isDeletionPendingCached: () => false,
  };
  const guard = loadFileGuard({
    BrandCatalog: catalog,
    FileUtils: { File: FakeFile },
    IOUtils: io,
    PathUtils: {
      profileDir: "/profile",
      join: (...parts) => parts.join("/"),
      parent: path => path.slice(0, path.lastIndexOf("/")) || "/",
    },
    Services: { appinfo: { OS: "Linux" } },
    toNativePath: path => path,
  });

  const roots = await guard.ensureBrandRoots("brand-1");
  assert.equal(roots.uploadRoot, "/profile/brand-files/brand-1/upload_root");
  assert.equal(roots.downloadRoot, "/profile/brand-files/brand-1/download_root");
  assert.equal(JSON.stringify(calls), JSON.stringify([
    ["/profile/brand-files/brand-1/upload_root", {
      createAncestors: true,
      ignoreExisting: true,
      permissions: 0o700,
    }],
    ["/profile/brand-files/brand-1/download_root", {
      createAncestors: true,
      ignoreExisting: true,
      permissions: 0o700,
    }],
  ]));
  assert.equal(modes.get("/profile/brand-files/brand-1/upload_root"), 0o700);
  assert.equal(modes.get("/profile/brand-files/brand-1/download_root"), 0o700);

  modes.set("/profile/brand-files/brand-1/upload_root", 0o755);
  await guard.ensureBrandUploadRoot("brand-1");
  assert.equal(modes.get("/profile/brand-files/brand-1/upload_root"), 0o700);
  await guard.ensureBrandDownloadRoot("brand-1");
});

test("async brand root helpers use cached custom roots and reject deleting brands", async () => {
  const calls = [];
  class FakeFile {
    constructor(path) {
      this.path = path;
    }
    exists() { return true; }
    isDirectory() { return true; }
    isSymlink() { return false; }
    get permissions() { return 0o700; }
  }
  const brand = {
    uuid: "brand-custom",
    uploadDir: "/custom/uploads",
    downloadDir: "/custom/downloads",
  };
  let deleting = false;
  const guard = loadFileGuard({
    BrandCatalog: {
      getCachedBrand: () => brand,
      isDeletionPendingCached: () => deleting,
    },
    FileUtils: { File: FakeFile },
    IOUtils: {
      async makeDirectory(path, options) {
        calls.push([path, options]);
      },
      async stat() {
        return { permissions: 0o700 };
      },
    },
    PathUtils: {
      profileDir: "/profile",
      join: (...parts) => parts.join("/"),
    },
    Services: { appinfo: { OS: "Linux" } },
    toNativePath: path => path,
  });
  const roots = await guard.ensureBrandRoots("brand-custom");
  assert.equal(roots.uploadRoot, "/custom/uploads");
  assert.equal(roots.downloadRoot, "/custom/downloads");
  assert.equal(JSON.stringify(calls.map(([path]) => path)), JSON.stringify(["/custom/uploads", "/custom/downloads"]));
  deleting = true;
  await assert.rejects(guard.ensureBrandRoots("brand-custom"), /deleted brand/);
});
