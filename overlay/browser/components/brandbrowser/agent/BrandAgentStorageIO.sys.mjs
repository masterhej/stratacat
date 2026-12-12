import { FileUtils } from "resource://gre/modules/FileUtils.sys.mjs";
import {
  agentError,
  arrayInputStreamForBytes,
  randomHexToken,
} from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";
import {
  resolveBrandDownloadRoot,
  resolveBrandUploadRoot,
} from "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs";

const PR_WRONLY = 0x02;
const PR_CREATE_FILE = 0x08;
const PR_TRUNCATE = 0x20;

function isWindowsPlatform() {
  try {
    return typeof Services !== "undefined" && Services?.appinfo?.OS === "WINNT";
  } catch {
    return false;
  }
}

function isCaseInsensitivePlatform() {
  try {
    return typeof Services !== "undefined" && ["WINNT", "Darwin"].includes(Services?.appinfo?.OS);
  } catch {
    return false;
  }
}

function hasPathUtils() {
  return typeof PathUtils !== "undefined" && typeof PathUtils?.join === "function";
}

function requirePathUtils() {
  if (!hasPathUtils()) {
    throw agentError("internal_error", "PathUtils is unavailable in this runtime");
  }
}

function isMissingFileError(ex) {
  const name = String(ex?.name ?? "");
  const msg = String(ex?.message ?? "");
  return (
    name === "NotFoundError" ||
    (typeof Cr !== "undefined" && ex?.result === Cr?.NS_ERROR_FILE_NOT_FOUND) ||
    ex?.code === "ENOENT" ||
    /NS_ERROR_FILE_NOT_FOUND|ENOENT|No such file/iu.test(msg)
  );
}

export function assertNotSymlink(filePath, label = "file", { checkParents = true, stopAtRoot = null } = {}) {
  const clean = String(filePath ?? "").trim();
  if (!clean || typeof FileUtils?.File !== "function") {
    return;
  }
  const stopNorm = stopAtRoot && hasPathUtils() ? comparablePath(stopAtRoot) : null;
  const checkOne = p => {
    let f;
    try {
      f = new FileUtils.File(p);
    } catch {
      throw agentError("invalid_params", `Invalid ${label} path: ${p}`);
    }
    try {
      if (typeof f.exists === "function" && !f.exists()) {
        if (typeof f.isSymlink === "function" && f.isSymlink()) {
          throw agentError("symlink_rejected", `Refusing dangling symlink ${label}: ${p}`);
        }
        return;
      }
      if (typeof f.isSymlink === "function" && f.isSymlink()) {
        throw agentError("symlink_rejected", `Refusing symlink ${label}: ${p}`);
      }
    } catch (ex) {
      if (ex?.agentCode) {
        throw ex;
      }
      if (isMissingFileError(ex)) {
        return;
      }
      throw agentError("symlink_rejected", `Unable to verify ${label} path safety (${p}): ${ex?.message ?? ex}`);
    }
  };
  checkOne(clean);
  if (checkParents && typeof PathUtils?.parent === "function") {
    let cur = PathUtils.parent(clean);
    const seen = new Set([clean]);
    let depth = 0;
    while (cur && !seen.has(cur) && depth < 32) {
      seen.add(cur);
      depth++;
      if (cur === "/" || cur === "/tmp" || cur === "/var" || cur === "/run") {
        break;
      }
      if (stopNorm && comparablePath(cur) === stopNorm) {
        break;
      }
      checkOne(cur);
      cur = PathUtils.parent(cur);
    }
  }
}

function isPathNotFoundError(error) {
  const msg = String(error?.message ?? error ?? "");
  return (
    error?.name === "NotFoundError" ||
    error?.code === "ENOENT" ||
    (typeof Cr !== "undefined" &&
      (error?.result === Cr?.NS_ERROR_FILE_NOT_FOUND ||
        error?.result === Cr?.NS_ERROR_FILE_TARGET_DOES_NOT_EXIST)) ||
    /NS_ERROR_FILE_NOT_FOUND|NS_ERROR_FILE_TARGET_DOES_NOT_EXIST|NS_ERROR_FILE_UNRECOGNIZED_PATH|ENOENT|No such file/iu.test(msg)
  );
}

function lexicalNormalizePath(raw) {
  const prefixMatch = /^([A-Za-z]:[\\/]+|[\\/]+)/u.exec(raw);
  const prefix = prefixMatch
    ? (isWindowsPlatform() ? prefixMatch[1].replace(/\//gu, "\\") : prefixMatch[1].replace(/\\/gu, "/"))
    : "";
  const rest = prefix ? raw.slice(prefixMatch[0].length) : raw;
  const parts = [];
  for (const part of rest.split(/[\\/]+/u)) {
    if (!part || part === ".") {
      continue;
    }
    if (part === "..") {
      if (!parts.length) {
        throw agentError("path_outside_root", "Path escapes its root");
      }
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  const sep = isWindowsPlatform() ? "\\" : "/";
  if (!parts.length && prefix) {
    return prefix;
  }
  return prefix + parts.join(sep);
}

function normalizeNativePath(value) {
  requirePathUtils();
  const raw = String(value ?? "");
  if (!raw || raw.includes("\0")) {
    throw agentError("invalid_params", "Path must be a non-empty string without null bytes");
  }
  const lexical = lexicalNormalizePath(raw);
  if (typeof PathUtils.normalize !== "function") {
    return lexical;
  }
  try {
    return PathUtils.normalize(lexical);
  } catch (error) {
    if (!isPathNotFoundError(error)) {
      throw agentError("invalid_params", `Invalid path: ${error?.message ?? raw}`);
    }
  }
  // Firefox 153 PathUtils.normalize() resolves realpath and throws NS_ERROR_FILE_NOT_FOUND
  // when a target file or directory has not been created yet. Resolve the nearest existing
  // ancestor canonically and re-join the uncreated trailing segments.
  if (typeof PathUtils.parent !== "function" || typeof PathUtils.filename !== "function") {
    return lexical;
  }
  const trailing = [];
  let cur = lexical;
  for (let depth = 0; depth < 64; depth++) {
    const parent = PathUtils.parent(cur);
    const leaf = PathUtils.filename(cur);
    if (!parent || parent === cur || !leaf) {
      break;
    }
    trailing.unshift(leaf);
    cur = parent;
    try {
      const resolvedBase = PathUtils.normalize(cur);
      return PathUtils.join(resolvedBase, ...trailing);
    } catch (error) {
      if (!isPathNotFoundError(error)) {
        throw agentError("invalid_params", `Invalid path: ${error?.message ?? raw}`);
      }
    }
  }
  return lexical;
}

function splitPathComponents(value) {
  const normalized = normalizeNativePath(value);
  let parts;
  if (typeof PathUtils?.split === "function") {
    parts = PathUtils.split(normalized);
  } else {
    const unified = normalized.replace(/\\/gu, "/");
    if (unified === "/") {
      parts = ["/"];
    } else if (unified.startsWith("/")) {
      parts = ["/", ...unified.slice(1).split("/").filter(Boolean)];
    } else {
      parts = unified.split("/").filter(Boolean);
    }
  }
  return isCaseInsensitivePlatform()
    ? parts.map(part => String(part).toLowerCase())
    : parts.map(part => String(part));
}

function comparablePath(value) {
  return splitPathComponents(value).join("\0");
}

export function isPathWithinRoot(rootPath, candidatePath, { allowEqual = true } = {}) {
  const rootParts = splitPathComponents(rootPath);
  const candParts = splitPathComponents(candidatePath);
  if (!rootParts.length || candParts.length < rootParts.length) {
    return false;
  }
  if (!allowEqual && candParts.length === rootParts.length) {
    return false;
  }
  for (let i = 0; i < rootParts.length; i++) {
    if (candParts[i] !== rootParts[i]) {
      return false;
    }
  }
  return true;
}

export function assertPathWithinRoot(rootPath, candidatePath, { allowEqual = false } = {}) {
  if (!isPathWithinRoot(rootPath, candidatePath, { allowEqual })) {
    throw agentError("path_outside_root", "Resolved path escapes the permitted root", {
      root: String(rootPath ?? ""),
      path: String(candidatePath ?? ""),
    });
  }
  return normalizeNativePath(candidatePath);
}

export function resolveConfinedPath(rootPath, ...segments) {
  requirePathUtils();
  const root = normalizeNativePath(rootPath);
  const cleanSegments = [];
  for (const segment of segments.flat()) {
    if (segment == null || segment === "") {
      continue;
    }
    const text = String(segment);
    if (text.includes("\0")) {
      throw agentError("invalid_params", "Null bytes are not permitted in path segments");
    }
    if (/^[A-Za-z]:/u.test(text) || /^[\\/]/u.test(text)) {
      throw agentError("path_outside_root", "Absolute or drive-prefixed path segments are not permitted", { segment: text });
    }
    for (const piece of text.split(/[\\/]+/u)) {
      if (!piece || piece === ".") {
        continue;
      }
      if (piece === "..") {
        throw agentError("path_outside_root", "Parent traversal segments are not permitted", { segment: text });
      }
      cleanSegments.push(piece);
    }
  }
  const joined = cleanSegments.length ? PathUtils.join(root, ...cleanSegments) : root;
  const resolved = assertPathWithinRoot(root, joined, { allowEqual: true });
  assertNotSymlink(resolved, "confined path", { checkParents: true, stopAtRoot: root });
  return resolved;
}

export function resolveBrandArtifactPath(brandUuid, kind, ...segments) {
  if (kind !== "download" && kind !== "upload") {
    throw agentError("invalid_params", `Unknown brand artifact root kind: ${String(kind)}`);
  }
  const root = kind === "download" ? resolveBrandDownloadRoot(brandUuid) : resolveBrandUploadRoot(brandUuid);
  if (!root) {
    throw agentError(
      kind === "download" ? "download_root_unavailable" : "upload_root_missing",
      "Brand artifact root is unavailable",
      { brand_uuid: String(brandUuid ?? "") },
    );
  }
  return resolveConfinedPath(root, ...segments);
}

async function enforcePrivateMode(path, mode, { directory = false } = {}) {
  if (isWindowsPlatform()) {
    return;
  }
  if (typeof IOUtils?.setPermissions !== "function") {
    throw agentError("internal_error", "IOUtils.setPermissions is unavailable on POSIX platform");
  }
  try {
    await IOUtils.setPermissions(path, mode);
  } catch (error) {
    throw agentError("internal_error", `Unable to enforce ${mode.toString(8)} permissions: ${error?.message ?? error}`, {
      path,
      mode,
    });
  }
  if (typeof IOUtils.stat !== "function") {
    throw agentError("internal_error", "IOUtils.stat is unavailable on POSIX platform");
  }
  const stat = await IOUtils.stat(path);
  const actual = Number(stat?.permissions ?? 0) & 0o777;
  if (actual !== mode) {
    throw agentError("internal_error", `Unable to enforce ${mode.toString(8)} permissions`, {
      path,
      mode,
      actual,
    });
  }
  if (directory && stat?.type && stat.type !== "directory") {
    throw agentError("invalid_params", "Path exists but is not a directory", { path });
  }
}

export async function ensurePrivateDir0700(dirPath) {
  requirePathUtils();
  if (typeof IOUtils?.makeDirectory !== "function") {
    throw agentError("internal_error", "IOUtils.makeDirectory is unavailable");
  }
  const path = normalizeNativePath(dirPath);
  assertNotSymlink(path, "directory");
  await IOUtils.makeDirectory(path, {
    createAncestors: true,
    ignoreExisting: true,
    permissions: 0o700,
  });
  if (typeof IOUtils.stat === "function") {
    const stat = await IOUtils.stat(path);
    if (stat?.type && stat.type !== "directory") {
      throw agentError("invalid_params", "Path exists but is not a directory", { path });
    }
  }
  await enforcePrivateMode(path, 0o700, { directory: true });
  return path;
}

function bytesForWrite(data) {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new TextEncoder().encode(String(data ?? ""));
}

async function createPrivateTempFile(parent, leaf, mode) {
  if (typeof IOUtils?.createUniqueFile === "function") {
    return IOUtils.createUniqueFile(parent, `.${leaf}.tmp`, mode);
  }
  return PathUtils.join(parent, `.${leaf}.${randomHexToken(6)}.tmp`);
}

export async function writePrivateFileAtomic(
  filePath,
  data,
  { mode = 0o600, enforceParent0700 = true } = {},
) {
  requirePathUtils();
  if (typeof IOUtils?.write !== "function") {
    throw agentError("internal_error", "IOUtils.write is unavailable");
  }
  const target = normalizeNativePath(filePath);
  assertNotSymlink(target, "destination");
  const parent = PathUtils.parent(target);
  if (!parent) {
    throw agentError("invalid_params", "Target file path must have a parent directory");
  }
  if (enforceParent0700) {
    await ensurePrivateDir0700(parent);
  } else {
    let parentStat = null;
    if (typeof IOUtils.stat === "function") {
      try {
        parentStat = await IOUtils.stat(parent);
      } catch {}
    }
    if (!parentStat) {
      await ensurePrivateDir0700(parent);
    } else if (parentStat.type && parentStat.type !== "directory") {
      throw agentError("invalid_params", "Parent path exists but is not a directory", { path: parent });
    }
  }
  const leaf = PathUtils.filename(target) || "agent-file";
  const tmpPath = await createPrivateTempFile(parent, leaf, mode);
  const bytes = bytesForWrite(data);
  try {
    // IOUtils.write options.mode is a WriteMode string enum ("overwrite"), NOT a POSIX permission mask!
    await IOUtils.write(tmpPath, bytes, { mode: "overwrite", flush: true });
    await enforcePrivateMode(tmpPath, mode);
    if (typeof IOUtils.move !== "function") {
      throw agentError("internal_error", "IOUtils.move is unavailable; refusing non-atomic write");
    }
    await IOUtils.move(tmpPath, target);
    await enforcePrivateMode(target, mode);
    return target;
  } catch (error) {
    try {
      await IOUtils.remove?.(tmpPath, { ignoreAbsent: true });
    } catch {}
    throw error;
  }
}

export async function readSafeFileText(sourcePath, { maxBytes = 50 * 1024 * 1024 } = {}) {
  requirePathUtils();
  const src = normalizeNativePath(sourcePath);
  assertNotSymlink(src, "source");
  let stat;
  try {
    stat = await IOUtils.stat(src);
  } catch {
    throw agentError("not_found", `File not found: ${src}`);
  }
  if (stat.type !== "regular") {
    throw agentError("invalid_params", `Source path must be a regular file: ${src}`);
  }
  if (stat.size > maxBytes) {
    throw agentError("too_large", `File exceeds ${maxBytes} byte limit`);
  }
  const bytes = await IOUtils.read(src, { maxBytes });
  return new TextDecoder("utf-8").decode(bytes);
}

export class SerializedPathWriter {
  constructor({ writeFn = null } = {}) {
    this._writeFn = writeFn ?? writePrivateFileAtomic;
    this._tails = new Map();
  }

  get size() {
    return this._tails.size;
  }

  _keyFor(filePath) {
    try {
      if (hasPathUtils() && filePath) {
        return comparablePath(filePath);
      }
    } catch {}
    return String(filePath ?? "");
  }

  write(filePath, data, options = {}) {
    const key = this._keyFor(filePath);
    const previous = this._tails.get(key) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this._writeFn(filePath, data, options));
    const tail = run.finally(() => {
      if (this._tails.get(key) === tail) {
        this._tails.delete(key);
      }
    });
    tail.catch(() => {});
    this._tails.set(key, tail);
    return run;
  }

  async flush(filePath = null) {
    if (filePath != null) {
      const key = this._keyFor(filePath);
      while (this._tails.has(key)) {
        await this._tails.get(key).catch(() => {});
      }
      return;
    }
    while (this._tails.size) {
      await Promise.allSettled(Array.from(this._tails.values()));
    }
  }
}

export const sharedSerializedPathWriter = new SerializedPathWriter();

export async function computeFileSha256Hex(filePath) {
  if (typeof IOUtils?.computeHexDigest !== "function") {
    throw agentError("internal_error", "IOUtils.computeHexDigest is unavailable");
  }
  const normalized = normalizeNativePath(filePath);
  assertNotSymlink(normalized, "hash target");
  const digest = await IOUtils.computeHexDigest(normalized, "sha256");
  return String(digest ?? "").toLowerCase();
}

function localFileForPath(path) {
  if (typeof Cc === "undefined" || typeof Ci === "undefined" || !Cc?.["@mozilla.org/file/local;1"] || !Ci?.nsIFile) {
    throw agentError("internal_error", "nsIFile is unavailable in this runtime");
  }
  const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
  file.initWithPath(path);
  return file;
}

function normalizeZipEntryName(name) {
  const raw = String(name ?? "").replace(/\\/gu, "/");
  if (!raw || raw.length > 1024 || /[\0\r\n]/u.test(raw) || raw.startsWith("/") || /^[A-Za-z]:/u.test(raw)) {
    throw agentError("invalid_params", "Invalid ZIP entry name", { name: raw });
  }
  const parts = raw.split("/").filter(part => part !== "");
  if (!parts.length || parts.some(part => part === "." || part === "..")) {
    throw agentError("invalid_params", "ZIP entry traversal is not permitted", { name: raw });
  }
  const normalized = parts.join("/");
  return raw.endsWith("/") ? `${normalized}/` : normalized;
}

export async function createZipArchive(zipPath, entries = []) {
  requirePathUtils();
  if (!Array.isArray(entries)) {
    throw agentError("invalid_params", "ZIP entries must be an array");
  }
  if (typeof Cc === "undefined" || typeof Ci === "undefined" || !Cc?.["@mozilla.org/zipwriter;1"] || !Ci?.nsIZipWriter) {
    throw agentError("internal_error", "nsIZipWriter is unavailable in this runtime");
  }
  const target = normalizeNativePath(zipPath);
  assertNotSymlink(target, "zip archive");
  const parent = PathUtils.parent(target);
  if (!parent) {
    throw agentError("invalid_params", "ZIP archive path must have a parent directory");
  }
  await ensurePrivateDir0700(parent);
  const leaf = PathUtils.filename(target) || "archive.zip";
  const tmpPath = await createPrivateTempFile(parent, leaf, 0o600);
  let writer = null;
  try {
    writer = Cc["@mozilla.org/zipwriter;1"].createInstance(Ci.nsIZipWriter);
    const file = localFileForPath(tmpPath);
    writer.open(file, PR_WRONLY | PR_CREATE_FILE | PR_TRUNCATE);
    const compressionDefault = typeof writer.COMPRESSION_DEFAULT === "number" ? writer.COMPRESSION_DEFAULT : 6;
    const seenNames = new Set();
    for (const entry of entries) {
      const name = normalizeZipEntryName(entry?.name ?? entry?.path ?? "");
      if (seenNames.has(name)) {
        throw agentError("invalid_params", `Duplicate ZIP entry name: ${name}`);
      }
      seenNames.add(name);
      const mtimeMs = Number(entry?.mtime ?? entry?.modifiedAt ?? Date.now());
      const prTime = Math.max(0, Math.floor((Number.isFinite(mtimeMs) ? mtimeMs : Date.now()) * 1000));
      const compression = Number.isFinite(Number(entry?.compression)) ? Number(entry.compression) : compressionDefault;
      // Pass aQueue = false so entries are written synchronously before writer.close().
      if (name.endsWith("/")) {
        writer.addEntryDirectory(name, prTime, false);
      } else if (entry?.filePath || entry?.sourcePath) {
        const sourcePath = normalizeNativePath(entry.filePath ?? entry.sourcePath);
        assertNotSymlink(sourcePath, "zip entry source");
        writer.addEntryFile(name, compression, localFileForPath(sourcePath), false);
      } else {
        const bytes = bytesForWrite(entry?.data ?? "");
        writer.addEntryStream(name, prTime, compression, arrayInputStreamForBytes(bytes), false);
      }
    }
    writer.close();
    writer = null;
    await enforcePrivateMode(tmpPath, 0o600);
    if (typeof IOUtils?.move !== "function") {
      throw agentError("internal_error", "IOUtils.move is unavailable; refusing non-atomic ZIP creation");
    }
    await IOUtils.move(tmpPath, target);
    await enforcePrivateMode(target, 0o600);
    return target;
  } catch (error) {
    try {
      writer?.close?.();
    } catch {}
    try {
      await IOUtils?.remove?.(tmpPath, { ignoreAbsent: true });
    } catch {}
    throw error;
  }
}
