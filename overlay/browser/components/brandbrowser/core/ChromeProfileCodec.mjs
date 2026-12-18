// Pure-JS Chrome profile binary and crypto codec for Linux profile migration.
// Uses only standard ECMAScript + WebCrypto (globalThis.crypto.subtle),
// TextEncoder/TextDecoder, and TypedArrays so it runs identically in Gecko ESM
// and Node 22+ unit tests with zero Node built-ins.

export const CHROME_LINUX_V10_PASSWORD = "peanuts";
export const CHROME_LINUX_V10_SALT = "saltysalt";
export const CHROME_LINUX_V10_IV_BYTE = 0x20;

export const BUILTIN_TRACKER_DOMAINS = Object.freeze([
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "google-analytics.com",
  "googletagmanager.com",
  "facebook.net",
  "criteo.com",
  "criteo.net",
  "adnxs.com",
  "rubiconproject.com",
  "pubmatic.com",
  "openx.net",
  "taboola.com",
  "outbrain.com",
  "quantserve.com",
  "scorecardresearch.com",
  "hotjar.com",
  "segment.io",
  "mixpanel.com",
  "amplitude.com",
  "clarity.ms",
  "demdex.net",
  "krxd.net",
  "rlcdn.com",
  "liveramp.com",
  "tapad.com",
  "bluekai.com",
  "exelator.com",
  "lotame.com",
  "adsrvr.org",
  "bidswitch.net",
  "casalemedia.com",
  "amazon-adsystem.com",
  "sharethis.com",
  "addthis.com",
  "branch.io",
  "appsflyer.com",
  "adjust.com",
  "tiktokw.us",
  "omtrdc.net",
  "2mdn.net",
  "moatads.com",
]);

const WEBKIT_TO_UNIX_EPOCH_OFFSET_SEC = 11644473600;
const SESSION_PERSIST_TTL_SEC = 30 * 24 * 3600;

const MAX_SNAPPY_OUTPUT_BYTES = 32 * 1024 * 1024;
const MAX_LEVELDB_BLOCK_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_LEVELDB_DECODED_BYTES = 64 * 1024 * 1024;
const MAX_LEVELDB_BLOCKS_PER_TABLE = 100000;
const MAX_LEVELDB_ENTRIES_PER_BLOCK = 500000;
const MAX_WAL_RECORD_BYTES = 32 * 1024 * 1024;
const LEVELDB_WAL_BLOCK_SIZE = 32768;
const LEVELDB_TABLE_MAGIC = 0xdb4775248b80fb57n;

const MAX_V8_DEPTH = 64;
const MAX_V8_ALLOC_BYTES = 16 * 1024 * 1024;
const MAX_V8_COLLECTION_ITEMS = 100000;
const DEFAULT_MAX_V8_ALLOC_UNITS = 250000;
const MAX_IDB_KEY_DEPTH = 64;
const MAX_IDB_ARRAY_ITEMS = 10000;
const MAX_BOOKMARK_DEPTH = 64;

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function toUint8Array(input) {
  if (input == null) {
    return new Uint8Array(0);
  }
  if (input instanceof Uint8Array) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (Array.isArray(input)) {
    return Uint8Array.from(input);
  }
  return null;
}

function decodeLatin1Bytes(bytes) {
  let out = "";
  const chunk = 4096;
  for (let i = 0; i < bytes.length; i += chunk) {
    const end = Math.min(i + chunk, bytes.length);
    const codes = new Array(end - i);
    for (let j = i; j < end; j++) {
      codes[j - i] = bytes[j];
    }
    out += String.fromCharCode(...codes);
  }
  return out;
}

function decodeUtf16CodeUnitsLE(bytes) {
  if (!bytes || bytes.byteLength % 2 !== 0) {
    return null;
  }
  const unitCount = bytes.byteLength / 2;
  let out = "";
  const chunk = 4096;
  for (let i = 0; i < unitCount; i += chunk) {
    const end = Math.min(i + chunk, unitCount);
    const codes = new Array(end - i);
    for (let j = i; j < end; j++) {
      const off = j * 2;
      codes[j - i] = bytes[off] | (bytes[off + 1] << 8);
    }
    out += String.fromCharCode(...codes);
  }
  return out;
}

function decodeUtf16CodeUnitsBE(bytes) {
  if (!bytes || bytes.byteLength % 2 !== 0) {
    return null;
  }
  const unitCount = bytes.byteLength / 2;
  let out = "";
  const chunk = 4096;
  for (let i = 0; i < unitCount; i += chunk) {
    const end = Math.min(i + chunk, unitCount);
    const codes = new Array(end - i);
    for (let j = i; j < end; j++) {
      const off = j * 2;
      codes[j - i] = (bytes[off] << 8) | bytes[off + 1];
    }
    out += String.fromCharCode(...codes);
  }
  return out;
}

function bytesEqual(a, b) {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function compareBytes(a, b) {
  const len = Math.min(a.byteLength, b.byteLength);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) {
      return a[i] - b[i];
    }
  }
  return a.byteLength - b.byteLength;
}

function bytesToMapKey(bytes) {
  return decodeLatin1Bytes(bytes);
}

function hasControlBytes(bytes) {
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i];
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      return true;
    }
  }
  return false;
}

/**
 * Convert Chromium WebKit timestamp (microseconds since 1601-01-01 UTC)
 * to Unix epoch seconds (clamped >= 0).
 */
export function webkitMicrosToUnixSeconds(webkitMicros) {
  if (webkitMicros === null || webkitMicros === undefined || webkitMicros === "" || typeof webkitMicros === "boolean") {
    return 0;
  }
  if (typeof webkitMicros === "bigint") {
    if (webkitMicros <= 0n) {
      return 0;
    }
    const sec = webkitMicros / 1000000n - BigInt(WEBKIT_TO_UNIX_EPOCH_OFFSET_SEC);
    if (sec <= 0n) {
      return 0;
    }
    const num = Number(sec);
    return Number.isFinite(num) ? Math.floor(num) : 0;
  }
  const n = Number(webkitMicros);
  if (!Number.isFinite(n) || n <= 0) {
    return 0;
  }
  const unix = Math.floor(n / 1e6 - WEBKIT_TO_UNIX_EPOCH_OFFSET_SEC);
  return unix > 0 ? unix : 0;
}

/**
 * Map Chromium cookie samesite integer or string to 'none' | 'lax' | 'strict'.
 */
export function mapChromeSameSite(raw) {
  if (typeof raw === "number") {
    if (raw === 0) return "none";
    if (raw === 2) return "strict";
    return "lax";
  }
  const text = String(raw ?? "").trim().toLowerCase();
  if (text === "0" || text === "none" || text === "no_restriction" || text === "samesite_none") {
    return "none";
  }
  if (text === "2" || text === "strict" || text === "strict_mode" || text === "samesite_strict") {
    return "strict";
  }
  return "lax";
}

/**
 * Normalize a domain or cookie host pattern by trimming, lowercasing,
 * and stripping leading wildcards (*.) and dots.
 */
export function normalizeDomainPattern(domain) {
  let text = String(domain ?? "").trim().toLowerCase();
  if (!text) {
    return "";
  }
  while (text.startsWith("*.") || text.startsWith(".")) {
    text = text.startsWith("*.") ? text.slice(2) : text.slice(1);
  }
  text = text.replace(/\.+$/u, "");
  return text;
}

function hostMatchesPattern(normalizedHost, normalizedPattern) {
  if (!normalizedHost || !normalizedPattern) {
    return false;
  }
  return normalizedHost === normalizedPattern || normalizedHost.endsWith("." + normalizedPattern);
}

/**
 * Check whether a hostname passes includeDomains / excludeDomains / skipTrackers filters.
 * Explicit excludeDomains always wins over includeDomains.
 * Explicit includeDomains overrides skipTrackers for domains it names.
 */
export function domainMatchesFilter(host, {
  includeDomains = [],
  excludeDomains = [],
  skipTrackers = false,
} = {}) {
  const normHost = normalizeDomainPattern(host);
  if (!normHost) {
    return false;
  }

  const excludes = Array.isArray(excludeDomains)
    ? excludeDomains.map(normalizeDomainPattern).filter(Boolean)
    : [];
  for (const pat of excludes) {
    if (hostMatchesPattern(normHost, pat)) {
      return false;
    }
  }

  const includes = Array.isArray(includeDomains)
    ? includeDomains.map(normalizeDomainPattern).filter(Boolean)
    : [];
  if (includes.length > 0) {
    for (const pat of includes) {
      if (hostMatchesPattern(normHost, pat)) {
        return true;
      }
    }
    return false;
  }

  if (skipTrackers) {
    for (const tracker of BUILTIN_TRACKER_DOMAINS) {
      if (hostMatchesPattern(normHost, tracker)) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Derive the Chrome Linux --password-store=basic AES-128-CBC CryptoKey
 * using PBKDF2-SHA1 (password 'peanuts', salt 'saltysalt', iterations 1, 128 bits).
 */
export async function deriveChromeLinuxV10Key(cryptoImpl = globalThis.crypto) {
  if (!cryptoImpl?.subtle) {
    throw new Error("WebCrypto subtle API is unavailable");
  }
  const baseKey = await cryptoImpl.subtle.importKey(
    "raw",
    UTF8_ENCODER.encode(CHROME_LINUX_V10_PASSWORD),
    { name: "PBKDF2" },
    false,
    ["deriveKey"],
  );
  return cryptoImpl.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: UTF8_ENCODER.encode(CHROME_LINUX_V10_SALT),
      iterations: 1,
      hash: "SHA-1",
    },
    baseKey,
    { name: "AES-CBC", length: 128 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Decrypt a Chrome Linux v10 encrypted cookie value (or decode plaintext fallback).
 * Supports Chromium Cookie DB v24+ 32-byte SHA-256(host_key) prefix stripping.
 * Never throws on corrupt ciphertext; returns { ok: true, value } or { ok: false, reason }.
 */
export async function decryptChromeLinuxV10(encryptedBytes, {
  key = null,
  cryptoImpl = globalThis.crypto,
  dbVersion = 0,
  hostKey = "",
} = {}) {
  const bytes = toUint8Array(encryptedBytes);
  if (bytes === null) {
    return { ok: false, reason: "invalid_input" };
  }
  if (bytes.byteLength === 0) {
    return { ok: true, value: "" };
  }

  // Check for 'v11' (OS keyring / libsecret / kwallet).
  if (bytes.byteLength >= 3 && bytes[0] === 0x76 && bytes[1] === 0x31 && bytes[2] === 0x31) {
    return { ok: false, reason: "v11_keyring_unsupported" };
  }

  // Check for 'v10' (basic password store AES-128-CBC).
  if (bytes.byteLength >= 3 && bytes[0] === 0x76 && bytes[1] === 0x31 && bytes[2] === 0x30) {
    const ciphertext = bytes.subarray(3);
    if (ciphertext.byteLength === 0 || ciphertext.byteLength % 16 !== 0) {
      return { ok: false, reason: "invalid_ciphertext_length" };
    }
    if (!cryptoImpl?.subtle) {
      return { ok: false, reason: "webcrypto_unavailable" };
    }
    let plain;
    try {
      const aesKey = key ?? await deriveChromeLinuxV10Key(cryptoImpl);
      const iv = new Uint8Array(16).fill(CHROME_LINUX_V10_IV_BYTE);
      const plainBuf = await cryptoImpl.subtle.decrypt(
        { name: "AES-CBC", iv },
        aesKey,
        ciphertext,
      );
      plain = new Uint8Array(plainBuf);
    } catch {
      return { ok: false, reason: "decrypt_failed" };
    }

    const versionNum = Number(dbVersion) || 0;
    const hostStr = String(hostKey ?? "");
    let hostHashChecked = false;
    let hostHashMatched = false;

    if (versionNum >= 24 && plain.byteLength >= 32 && hostStr.length > 0) {
      hostHashChecked = true;
      try {
        const digestBuf = await cryptoImpl.subtle.digest("SHA-256", UTF8_ENCODER.encode(hostStr));
        const expectedDigest = new Uint8Array(digestBuf);
        if (bytesEqual(plain.subarray(0, 32), expectedDigest)) {
          plain = plain.subarray(32);
          hostHashMatched = true;
        }
      } catch {
        return { ok: false, reason: "hash_verification_failed" };
      }
    }

    if (hostHashChecked && !hostHashMatched && hasControlBytes(plain.subarray(0, 32))) {
      return { ok: false, reason: "v24_host_hash_mismatch" };
    }

    try {
      const value = UTF8_FATAL_DECODER.decode(plain);
      return { ok: true, value };
    } catch {
      return {
        ok: false,
        reason: hostHashChecked && !hostHashMatched ? "v24_host_hash_mismatch" : "invalid_utf8",
      };
    }
  }

  // Plaintext fallback (no v10/v11 prefix).
  return { ok: true, value: UTF8_DECODER.decode(bytes) };
}

function mapChromeSourceScheme(rawScheme, isSecure) {
  if (typeof rawScheme === "number") {
    if (rawScheme === 2) return "https";
    if (rawScheme === 1) return "http";
    return isSecure ? "https" : "http";
  }
  const text = String(rawScheme ?? "").trim().toLowerCase();
  if (text === "https" || text === "2" || text === "scheme_https") {
    return "https";
  }
  if (text === "http" || text === "1" || text === "scheme_http") {
    return "http";
  }
  return isSecure ? "https" : "http";
}

/**
 * Decode a single Chromium SQLite cookies table row into a Stratacat cookie object.
 */
export async function decodeChromeCookieRow(row, {
  key = null,
  cryptoImpl = globalThis.crypto,
  dbVersion = 0,
  filter = null,
  persistSessionCookies = true,
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  if (!row || typeof row !== "object") {
    return { ok: false, skipped: true, reason: "invalid_row" };
  }

  const host = String(row.host_key ?? "").trim();
  const name = String(row.name ?? "");
  if (!host || !name || /[\r\n\0]/u.test(host) || /[\r\n\0]/u.test(name)) {
    return { ok: false, skipped: true, reason: "missing_host_or_name" };
  }

  if (filter && !domainMatchesFilter(host, filter)) {
    return { ok: false, skipped: true, reason: "filtered_domain" };
  }

  const rawExpiresUtc = row.expires_utc ?? 0;
  const numericExpiresUtc = typeof rawExpiresUtc === "bigint"
    ? (rawExpiresUtc > 0n ? 1 : 0)
    : (Number(rawExpiresUtc) || 0);
  const hasExpires = row.has_expires !== undefined && row.has_expires !== null
    ? Boolean(Number(row.has_expires))
    : numericExpiresUtc > 0;

  const rawIsSession = !hasExpires || numericExpiresUtc <= 0;
  let isSession = rawIsSession;
  let expiry = 0;

  if (!rawIsSession) {
    expiry = webkitMicrosToUnixSeconds(rawExpiresUtc);
    if (expiry <= nowSec) {
      return { ok: false, skipped: true, reason: "expired" };
    }
    isSession = false;
  } else if (persistSessionCookies) {
    isSession = false;
    expiry = Math.floor(Number(nowSec) || 0) + SESSION_PERSIST_TTL_SEC;
  } else {
    isSession = true;
    expiry = 0;
  }

  let value = typeof row.value === "string" ? row.value : "";
  if (value === "" && row.encrypted_value != null) {
    const encBytes = toUint8Array(row.encrypted_value);
    if (encBytes && encBytes.byteLength > 0) {
      const dec = await decryptChromeLinuxV10(encBytes, {
        key,
        cryptoImpl,
        dbVersion,
        hostKey: host,
      });
      if (!dec.ok) {
        return { ok: false, skipped: true, reason: dec.reason || "decrypt_failed" };
      }
      value = dec.value;
    }
  }

  const isSecure = Boolean(Number(row.is_secure));
  const isHttpOnly = Boolean(Number(row.is_httponly));
  const path = String(row.path ?? "/").trim() || "/";

  return {
    ok: true,
    cookie: {
      host,
      name,
      value,
      path,
      isSecure,
      isHttpOnly,
      sameSite: mapChromeSameSite(row.samesite),
      expiry,
      isSession,
      scheme: mapChromeSourceScheme(row.source_scheme, isSecure),
    },
  };
}

/**
 * Pure-JS Snappy block decompressor with strict bounds checks and 32 MiB output cap.
 */
export function decompressSnappyBlock(input) {
  const bytes = toUint8Array(input);
  if (!bytes || bytes.byteLength === 0) {
    throw new Error("Snappy input is empty");
  }

  // Decode varint32 uncompressed length.
  let pos = 0;
  let uncompressedLength = 0;
  let shift = 0;
  while (true) {
    if (pos >= bytes.byteLength || shift > 28) {
      throw new Error("Invalid Snappy uncompressed length varint");
    }
    const b = bytes[pos++];
    if (shift === 28 && b > 0x0f) {
      throw new Error("Snappy uncompressed length overflow");
    }
    uncompressedLength = (uncompressedLength | ((b & 0x7f) << shift)) >>> 0;
    if ((b & 0x80) === 0) {
      break;
    }
    shift += 7;
  }

  if (uncompressedLength > MAX_SNAPPY_OUTPUT_BYTES) {
    throw new Error("Snappy uncompressed length exceeds 32 MiB limit");
  }

  const out = new Uint8Array(uncompressedLength);
  let outPos = 0;

  while (pos < bytes.byteLength) {
    const tag = bytes[pos++];
    const tagType = tag & 0x03;

    if (tagType === 0) {
      // Literal.
      let len = tag >>> 2;
      if (len < 60) {
        len += 1;
      } else {
        const extraBytes = len - 59;
        if (pos + extraBytes > bytes.byteLength) {
          throw new Error("Snappy literal length truncated");
        }
        let extra = 0;
        for (let i = 0; i < extraBytes; i++) {
          extra += bytes[pos++] * (2 ** (i * 8));
        }
        len = extra + 1;
      }
      if (len <= 0 || len > bytes.byteLength - pos) {
        throw new Error("Snappy literal out of input bounds");
      }
      if (len > uncompressedLength - outPos) {
        throw new Error("Snappy literal exceeds uncompressed length");
      }
      out.set(bytes.subarray(pos, pos + len), outPos);
      pos += len;
      outPos += len;
    } else {
      // Copy (1-byte, 2-byte, or 4-byte offset).
      let len = 0;
      let offset = 0;
      if (tagType === 1) {
        len = ((tag >>> 2) & 0x07) + 4;
        if (pos >= bytes.byteLength) {
          throw new Error("Snappy copy-1 offset truncated");
        }
        offset = ((tag & 0xe0) << 3) | bytes[pos++];
      } else if (tagType === 2) {
        len = (tag >>> 2) + 1;
        if (pos + 2 > bytes.byteLength) {
          throw new Error("Snappy copy-2 offset truncated");
        }
        offset = bytes[pos] | (bytes[pos + 1] << 8);
        pos += 2;
      } else {
        len = (tag >>> 2) + 1;
        if (pos + 4 > bytes.byteLength) {
          throw new Error("Snappy copy-4 offset truncated");
        }
        offset = (
          bytes[pos] |
          (bytes[pos + 1] << 8) |
          (bytes[pos + 2] << 16) |
          (bytes[pos + 3] << 24)
        ) >>> 0;
        pos += 4;
      }

      if (offset === 0 || offset > outPos) {
        throw new Error("Snappy copy offset out of bounds");
      }
      if (len > uncompressedLength - outPos) {
        throw new Error("Snappy copy exceeds uncompressed length");
      }

      for (let i = 0; i < len; i++) {
        out[outPos] = out[outPos - offset];
        outPos += 1;
      }
    }
  }

  if (outPos !== uncompressedLength) {
    throw new Error("Snappy decompressed output length mismatch");
  }

  return out;
}

// ---------------------------------------------------------------------------
// LevelDB SSTable (.ldb / .sst) and WAL (.log) Reader
// ---------------------------------------------------------------------------

function readVarint32(bytes, offset, limit = bytes.byteLength) {
  let pos = offset;
  let value = 0;
  let shift = 0;
  while (pos < limit && shift <= 28) {
    const b = bytes[pos++];
    if (shift === 28 && b > 0x0f) {
      return null;
    }
    value = (value | ((b & 0x7f) << shift)) >>> 0;
    if ((b & 0x80) === 0) {
      return { value, next: pos };
    }
    shift += 7;
  }
  return null;
}

function readVarint64BigInt(bytes, offset, limit = bytes.byteLength) {
  let pos = offset;
  let value = 0n;
  let shift = 0n;
  let count = 0;
  while (pos < limit && count < 10) {
    const b = bytes[pos++];
    if (count === 9 && b > 0x01) {
      return null;
    }
    value |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { value, next: pos };
    }
    shift += 7n;
    count += 1;
  }
  return null;
}

function readBlockHandle(bytes, offset, limit = bytes.byteLength) {
  const offRes = readVarint64BigInt(bytes, offset, limit);
  if (!offRes) return null;
  const sizeRes = readVarint64BigInt(bytes, offRes.next, limit);
  if (!sizeRes) return null;
  if (offRes.value > BigInt(Number.MAX_SAFE_INTEGER) || sizeRes.value > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return {
    offset: Number(offRes.value),
    size: Number(sizeRes.value),
    next: sizeRes.next,
  };
}

function readLevelDbBlock(fileBytes, handle) {
  if (!handle || handle.offset < 0 || handle.size < 0) {
    return null;
  }
  if (handle.size > MAX_LEVELDB_BLOCK_BYTES) {
    return null;
  }
  if (handle.offset > fileBytes.byteLength - 5 || handle.size > fileBytes.byteLength - 5 - handle.offset) {
    return null;
  }
  const raw = fileBytes.subarray(handle.offset, handle.offset + handle.size);
  const compressionType = fileBytes[handle.offset + handle.size];
  if (compressionType === 0) {
    return raw;
  }
  if (compressionType === 1) {
    try {
      return decompressSnappyBlock(raw);
    } catch {
      return null;
    }
  }
  return null;
}

function makeLevelDbBudgetError() {
  const err = new RangeError("LevelDB decoded byte budget exceeded");
  err.code = "LEVELDB_BUDGET_EXCEEDED";
  return err;
}

function chargeLevelDbBudget(budget, bytesCount) {
  if (!budget) {
    return;
  }
  if (bytesCount < 0 || bytesCount > budget.maxBytes - budget.usedBytes) {
    throw makeLevelDbBudgetError();
  }
  budget.usedBytes += bytesCount;
}

function parseLevelDbBlockEntries(blockBytes, budget = null) {
  if (!blockBytes || blockBytes.byteLength < 4) {
    return [];
  }
  const view = new DataView(blockBytes.buffer, blockBytes.byteOffset, blockBytes.byteLength);
  const numRestarts = view.getUint32(blockBytes.byteLength - 4, true);
  if (numRestarts > (blockBytes.byteLength - 4) / 4) {
    return [];
  }
  const restartsOffset = blockBytes.byteLength - 4 - numRestarts * 4;
  if (restartsOffset < 0) {
    return [];
  }

  const entries = [];
  let prevKey = new Uint8Array(0);
  let pos = 0;

  while (pos < restartsOffset && entries.length < MAX_LEVELDB_ENTRIES_PER_BLOCK) {
    const startPos = pos;
    const sharedRes = readVarint32(blockBytes, pos, restartsOffset);
    if (!sharedRes) break;
    const nonSharedRes = readVarint32(blockBytes, sharedRes.next, restartsOffset);
    if (!nonSharedRes) break;
    const valLenRes = readVarint32(blockBytes, nonSharedRes.next, restartsOffset);
    if (!valLenRes) break;

    const shared = sharedRes.value;
    const nonShared = nonSharedRes.value;
    const valLen = valLenRes.value;
    pos = valLenRes.next;

    if (shared > prevKey.byteLength) {
      break;
    }
    if (nonShared > restartsOffset - pos) {
      break;
    }
    if (valLen > restartsOffset - pos - nonShared) {
      break;
    }
    const keyLen = shared + nonShared;
    if (keyLen > MAX_LEVELDB_BLOCK_BYTES) {
      break;
    }

    chargeLevelDbBudget(budget, keyLen + valLen);

    const key = new Uint8Array(keyLen);
    if (shared > 0) {
      key.set(prevKey.subarray(0, shared), 0);
    }
    if (nonShared > 0) {
      key.set(blockBytes.subarray(pos, pos + nonShared), shared);
    }
    pos += nonShared;

    const value = blockBytes.slice(pos, pos + valLen);
    pos += valLen;

    if (pos <= startPos) {
      break;
    }
    prevKey = key;
    entries.push({ key, value });
  }

  return entries;
}

function parseLevelDbSstable(fileBytes, emitRecord, budget = null) {
  if (!fileBytes || fileBytes.byteLength < 48) {
    return;
  }
  const view = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
  const magic = view.getBigUint64(fileBytes.byteLength - 8, true);
  if (magic !== LEVELDB_TABLE_MAGIC) {
    return;
  }

  const footerStart = fileBytes.byteLength - 48;
  const footerLimit = fileBytes.byteLength - 8;
  const metaHandle = readBlockHandle(fileBytes, footerStart, footerLimit);
  if (!metaHandle) {
    return;
  }
  const indexHandle = readBlockHandle(fileBytes, metaHandle.next, footerLimit);
  if (!indexHandle) {
    return;
  }

  const indexBlock = readLevelDbBlock(fileBytes, indexHandle);
  if (!indexBlock) {
    return;
  }
  const indexEntries = parseLevelDbBlockEntries(indexBlock, budget);
  const visitedHandles = new Set();

  let blocksRead = 0;
  for (const idxEntry of indexEntries) {
    if (blocksRead >= MAX_LEVELDB_BLOCKS_PER_TABLE) {
      break;
    }
    const dataHandle = readBlockHandle(idxEntry.value, 0, idxEntry.value.byteLength);
    if (!dataHandle) {
      continue;
    }
    const handleKey = `${dataHandle.offset}:${dataHandle.size}`;
    if (visitedHandles.has(handleKey)) {
      continue;
    }
    visitedHandles.add(handleKey);
    blocksRead += 1;

    const dataBlock = readLevelDbBlock(fileBytes, dataHandle);
    if (!dataBlock) {
      continue;
    }
    const dataEntries = parseLevelDbBlockEntries(dataBlock, budget);
    for (const entry of dataEntries) {
      if (entry.key.byteLength < 8) {
        continue;
      }
      const userKeyLen = entry.key.byteLength - 8;
      const keyView = new DataView(entry.key.buffer, entry.key.byteOffset, entry.key.byteLength);
      const tag = keyView.getBigUint64(userKeyLen, true);
      const type = Number(tag & 0xffn);
      const seq = tag >> 8n;
      if (type !== 0 && type !== 1) {
        continue;
      }
      emitRecord({
        userKey: entry.key.slice(0, userKeyLen),
        value: entry.value,
        seq,
        type,
      });
    }
  }
}

function parseLevelDbWriteBatch(batchBytes, emitRecord, budget = null) {
  if (!batchBytes || batchBytes.byteLength < 12) {
    return;
  }
  const view = new DataView(batchBytes.buffer, batchBytes.byteOffset, batchBytes.byteLength);
  const baseSeq = view.getBigUint64(0, true);
  const count = view.getUint32(8, true);
  if (count > MAX_LEVELDB_ENTRIES_PER_BLOCK) {
    return;
  }

  let pos = 12;
  const parsedOps = [];
  let batchDecodedBytes = 0;

  for (let i = 0; i < count; i++) {
    if (pos >= batchBytes.byteLength) {
      return;
    }
    const tag = batchBytes[pos++];
    const seq = baseSeq + BigInt(i);
    if (tag === 1) {
      const kLenRes = readVarint32(batchBytes, pos);
      if (!kLenRes || kLenRes.value > batchBytes.byteLength - kLenRes.next) {
        return;
      }
      const keyStart = kLenRes.next;
      const keyLen = kLenRes.value;
      pos = keyStart + keyLen;

      const vLenRes = readVarint32(batchBytes, pos);
      if (!vLenRes || vLenRes.value > batchBytes.byteLength - vLenRes.next) {
        return;
      }
      const valStart = vLenRes.next;
      const valLen = vLenRes.value;
      pos = valStart + valLen;

      batchDecodedBytes += keyLen + valLen;
      parsedOps.push({ type: 1, keyStart, keyLen, valStart, valLen, seq });
    } else if (tag === 0) {
      const kLenRes = readVarint32(batchBytes, pos);
      if (!kLenRes || kLenRes.value > batchBytes.byteLength - kLenRes.next) {
        return;
      }
      const keyStart = kLenRes.next;
      const keyLen = kLenRes.value;
      pos = keyStart + keyLen;

      batchDecodedBytes += keyLen;
      parsedOps.push({ type: 0, keyStart, keyLen, valStart: 0, valLen: 0, seq });
    } else {
      return;
    }
  }

  if (parsedOps.length !== count || pos !== batchBytes.byteLength) {
    return;
  }

  chargeLevelDbBudget(budget, batchDecodedBytes);

  for (const op of parsedOps) {
    const userKey = batchBytes.slice(op.keyStart, op.keyStart + op.keyLen);
    const value = op.type === 1
      ? batchBytes.slice(op.valStart, op.valStart + op.valLen)
      : new Uint8Array(0);
    emitRecord({ userKey, value, seq: op.seq, type: op.type });
  }
}

function concatUint8Arrays(chunks, totalLength) {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function parseLevelDbWal(fileBytes, emitRecord, budget = null) {
  if (!fileBytes || fileBytes.byteLength < 7) {
    return;
  }
  const view = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
  let fragments = null;
  let fragmentBytes = 0;

  for (let blockStart = 0; blockStart < fileBytes.byteLength; blockStart += LEVELDB_WAL_BLOCK_SIZE) {
    const blockEnd = Math.min(blockStart + LEVELDB_WAL_BLOCK_SIZE, fileBytes.byteLength);
    let pos = blockStart;

    while (pos + 7 <= blockEnd) {
      const length = view.getUint16(pos + 4, true);
      const recordType = fileBytes[pos + 6];
      pos += 7;

      if (recordType === 0 && length === 0) {
        // Zero-filled block trailer.
        break;
      }
      if (length > blockEnd - pos) {
        fragments = null;
        fragmentBytes = 0;
        break;
      }

      const payload = fileBytes.subarray(pos, pos + length);
      pos += length;

      if (recordType === 1) {
        // FULL record.
        fragments = null;
        fragmentBytes = 0;
        parseLevelDbWriteBatch(payload, emitRecord, budget);
      } else if (recordType === 2) {
        // FIRST fragment.
        if (payload.byteLength > MAX_WAL_RECORD_BYTES) {
          fragments = null;
          fragmentBytes = 0;
        } else {
          fragments = [payload];
          fragmentBytes = payload.byteLength;
        }
      } else if (recordType === 3) {
        // MIDDLE fragment.
        if (fragments) {
          if (fragmentBytes + payload.byteLength > MAX_WAL_RECORD_BYTES) {
            fragments = null;
            fragmentBytes = 0;
          } else {
            fragments.push(payload);
            fragmentBytes += payload.byteLength;
          }
        }
      } else if (recordType === 4) {
        // LAST fragment.
        if (fragments) {
          if (fragmentBytes + payload.byteLength <= MAX_WAL_RECORD_BYTES) {
            fragments.push(payload);
            fragmentBytes += payload.byteLength;
            const combined = concatUint8Arrays(fragments, fragmentBytes);
            parseLevelDbWriteBatch(combined, emitRecord, budget);
          }
          fragments = null;
          fragmentBytes = 0;
        }
      } else {
        fragments = null;
        fragmentBytes = 0;
        break;
      }
    }
  }
}

function normalizeFileCollection(files) {
  const list = [];
  if (!files) {
    return list;
  }
  if (files instanceof Map) {
    for (const [name, raw] of files.entries()) {
      const bytes = toUint8Array(raw);
      if (bytes) {
        list.push({ name: String(name ?? ""), bytes });
      }
    }
    return list;
  }
  if (Array.isArray(files)) {
    for (const item of files) {
      if (!item || typeof item !== "object") continue;
      const bytes = toUint8Array(item.bytes);
      if (bytes) {
        list.push({ name: String(item.name ?? ""), bytes });
      }
    }
    return list;
  }
  if (typeof files === "object") {
    for (const [name, raw] of Object.entries(files)) {
      const bytes = toUint8Array(raw);
      if (bytes) {
        list.push({ name, bytes });
      }
    }
  }
  return list;
}

/**
 * Read live key-value entries from LevelDB SSTables (.ldb/.sst) and WAL (.log) files,
 * applying records in LevelDB sequence-number order so newer puts/deletes win.
 */
export function readLevelDbEntries(files, options = {}) {
  const rawMaxDecoded = options?.maxDecodedBytes;
  const maxDecodedBytes = rawMaxDecoded === undefined
    ? DEFAULT_MAX_LEVELDB_DECODED_BYTES
    : Number(rawMaxDecoded);
  if (!Number.isFinite(maxDecodedBytes) || maxDecodedBytes < 0) {
    throw new RangeError("Invalid maxDecodedBytes option");
  }
  const budget = { usedBytes: 0, maxBytes: maxDecodedBytes };

  const normalized = normalizeFileCollection(files);
  const sstables = [];
  const logs = [];

  for (const file of normalized) {
    const lower = file.name.toLowerCase();
    if (lower.endsWith(".ldb") || lower.endsWith(".sst")) {
      sstables.push(file);
    } else if (lower.endsWith(".log")) {
      logs.push(file);
    }
  }

  sstables.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  logs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const latestByKey = new Map();
  let orderCounter = 0;

  const emitRecord = (rec) => {
    orderCounter += 1;
    const mapKey = bytesToMapKey(rec.userKey);
    const existing = latestByKey.get(mapKey);
    if (!existing || rec.seq > existing.seq || (rec.seq === existing.seq && orderCounter > existing.order)) {
      latestByKey.set(mapKey, {
        key: rec.userKey,
        value: rec.value,
        seq: rec.seq,
        type: rec.type,
        order: orderCounter,
      });
    }
  };

  for (const file of sstables) {
    try {
      parseLevelDbSstable(file.bytes, emitRecord, budget);
    } catch (err) {
      if (err?.code === "LEVELDB_BUDGET_EXCEEDED") {
        throw err;
      }
      // Skip corrupt SSTable safely.
    }
  }
  for (const file of logs) {
    try {
      parseLevelDbWal(file.bytes, emitRecord, budget);
    } catch (err) {
      if (err?.code === "LEVELDB_BUDGET_EXCEEDED") {
        throw err;
      }
      // Skip corrupt WAL safely.
    }
  }

  const live = [];
  for (const rec of latestByKey.values()) {
    if (rec.type === 1) {
      live.push({ key: rec.key, value: rec.value });
    }
  }

  live.sort((a, b) => compareBytes(a.key, b.key));
  return live;
}

// ---------------------------------------------------------------------------
// Strict Origin Validation & Chrome Local Storage Parser
// ---------------------------------------------------------------------------

function normalizeStrictOrigin(raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  // Reject leading/trailing/inner whitespace, NUL, userinfo '@', query '?',
  // fragment '#', backslash '\', and Chrome partitioned StorageKey '^'.
  if (/[\s\0@?#\\^]/u.test(raw)) {
    return null;
  }
  const canonicalInput = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  if (!/^https?:\/\/[^/]+$/iu.test(canonicalInput)) {
    return null;
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    !url.hostname ||
    url.origin === "null" ||
    canonicalInput.toLowerCase() !== url.origin.toLowerCase()
  ) {
    return null;
  }
  return { origin: url.origin, hostname: url.hostname };
}

function decodeChromeStorageString(encodingByte, payloadBytes) {
  if (encodingByte === 0x01) {
    try {
      return { ok: true, value: UTF8_FATAL_DECODER.decode(payloadBytes) };
    } catch {
      return { ok: false };
    }
  }
  if (encodingByte === 0x00) {
    const decoded = decodeUtf16CodeUnitsLE(payloadBytes);
    if (decoded === null) {
      return { ok: false };
    }
    return { ok: true, value: decoded };
  }
  return { ok: false };
}

/**
 * Parse Chrome Local Storage LevelDB files into { localStorage, stats }.
 */
export function parseChromeLocalStorage(files, filterOpts = {}) {
  const levelDbOpts = filterOpts?.maxDecodedBytes !== undefined
    ? { maxDecodedBytes: filterOpts.maxDecodedBytes }
    : undefined;
  const entries = readLevelDbEntries(files, levelDbOpts);
  const localStorage = {};
  const skippedOrigins = new Set();
  let totalKeys = 0;
  let skippedEntries = 0;

  for (const { key, value } of entries) {
    // Chrome localStorage item keys begin with '_' (0x5f).
    if (key.byteLength < 4 || key[0] !== 0x5f) {
      skippedEntries += 1;
      continue;
    }

    let sepIdx = -1;
    for (let i = 1; i < key.byteLength; i++) {
      if (key[i] === 0x00) {
        sepIdx = i;
        break;
      }
    }
    if (sepIdx <= 1 || sepIdx + 1 >= key.byteLength) {
      skippedEntries += 1;
      continue;
    }

    let rawOrigin;
    try {
      rawOrigin = UTF8_FATAL_DECODER.decode(key.subarray(1, sepIdx));
    } catch {
      skippedEntries += 1;
      continue;
    }
    // Never merge third-party partitioned storage (StorageKey '^' suffix) or malformed origins.
    const parsedOrigin = normalizeStrictOrigin(rawOrigin);
    if (!parsedOrigin) {
      skippedEntries += 1;
      continue;
    }

    if (!domainMatchesFilter(parsedOrigin.hostname, filterOpts)) {
      skippedOrigins.add(parsedOrigin.origin);
      continue;
    }

    const keyDecoded = decodeChromeStorageString(key[sepIdx + 1], key.subarray(sepIdx + 2));
    if (!keyDecoded.ok || UNSAFE_KEYS.has(keyDecoded.value) || UNSAFE_KEYS.has(parsedOrigin.origin)) {
      skippedEntries += 1;
      continue;
    }

    let valStr = "";
    if (value.byteLength > 0) {
      const valDecoded = decodeChromeStorageString(value[0], value.subarray(1));
      if (!valDecoded.ok) {
        skippedEntries += 1;
        continue;
      }
      valStr = valDecoded.value;
    }

    if (!Object.hasOwn(localStorage, parsedOrigin.origin)) {
      localStorage[parsedOrigin.origin] = {};
    }
    if (!Object.hasOwn(localStorage[parsedOrigin.origin], keyDecoded.value)) {
      totalKeys += 1;
    }
    localStorage[parsedOrigin.origin][keyDecoded.value] = valStr;
  }

  return {
    localStorage,
    stats: {
      origins: Object.keys(localStorage).length,
      keys: totalKeys,
      skipped_domains: skippedOrigins.size,
      skipped_entries: skippedEntries,
    },
  };
}

// ---------------------------------------------------------------------------
// Blink / V8 SerializedScriptValue Decoder
// ---------------------------------------------------------------------------

const V8_TYPED_ARRAY_CTORS = Object.freeze({
  0x62: Int8Array,          // 'b'
  0x42: Uint8Array,         // 'B'
  0x43: Uint8ClampedArray,  // 'C'
  0x77: Int16Array,         // 'w'
  0x57: Uint16Array,        // 'W'
  0x64: Int32Array,         // 'd'
  0x44: Uint32Array,        // 'D'
  0x66: Float32Array,       // 'f'
  0x46: Float64Array,       // 'F'
  0x71: BigInt64Array,      // 'q'
  0x51: BigUint64Array,     // 'Q'
  0x3f: DataView,           // '?'
});

function makeV8Error(reason) {
  const err = new Error(reason);
  err.v8Reason = reason;
  return err;
}

function assignValidatedArrayProperty(arr, declaredLen, key, value, isSparse) {
  if (typeof key === "number") {
    if (!Number.isInteger(key) || key < 0 || key >= declaredLen) {
      throw makeV8Error(isSparse ? "sparse_array_index_out_of_bounds" : "array_index_out_of_bounds");
    }
    arr[key] = value;
    return;
  }
  if (typeof key !== "string") {
    throw makeV8Error(isSparse ? "invalid_sparse_array_key" : "invalid_array_property_key");
  }
  if (key === "length" || UNSAFE_KEYS.has(key)) {
    throw makeV8Error(isSparse ? "unsafe_sparse_array_key" : "unsafe_array_property_key");
  }
  if (/^(?:0|[1-9]\d{0,9})$/u.test(key)) {
    const idx = Number(key);
    if (idx <= 0xfffffffe) {
      if (idx >= declaredLen) {
        throw makeV8Error(isSparse ? "sparse_array_index_out_of_bounds" : "array_index_out_of_bounds");
      }
      arr[idx] = value;
      return;
    }
  }
  Object.defineProperty(arr, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * Best-effort pure-JS decoder for Blink / V8 SerializedScriptValue payloads.
 * Guards against cyclic object references, deep nesting, and oversized allocations.
 */
export function decodeBlinkSerializedValue(input, options = {}) {
  const bytes = toUint8Array(input);
  if (!bytes || bytes.byteLength === 0) {
    return { ok: false, reason: "empty_input" };
  }

  const rawMaxUnits = options?.maxAllocUnits;
  const maxAllocUnits = rawMaxUnits === undefined
    ? DEFAULT_MAX_V8_ALLOC_UNITS
    : Number(rawMaxUnits);
  if (!Number.isFinite(maxAllocUnits) || maxAllocUnits < 0) {
    return { ok: false, reason: "invalid_max_alloc_units" };
  }

  const len = bytes.byteLength;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);
  let pos = 0;
  let v8End = len;
  let v8Version = 0;
  let allocUnitsUsed = 0;
  const objects = [];
  const activeIds = new Set();

  function chargeAllocUnits(units) {
    if (units < 0 || units > maxAllocUnits - allocUnitsUsed) {
      throw makeV8Error("alloc_budget_exceeded");
    }
    allocUnitsUsed += units;
  }

  function readU32Varint() {
    const res = readVarint32(bytes, pos, v8End);
    if (!res) {
      throw makeV8Error("truncated_varint");
    }
    pos = res.next;
    return res.value;
  }

  function skipPadding() {
    while (pos < v8End && bytes[pos] === 0x00) {
      pos += 1;
    }
  }

  function readArrayBufferView(buffer) {
    if (pos >= v8End) {
      throw makeV8Error("truncated_array_buffer_view");
    }
    const viewTag = bytes[pos++];
    const Ctor = V8_TYPED_ARRAY_CTORS[viewTag];
    if (!Ctor) {
      throw makeV8Error(`unsupported_view_tag_0x${viewTag.toString(16)}`);
    }
    const byteOffset = readU32Varint();
    const byteLength = readU32Varint();
    if (v8Version >= 14) {
      // V8 >= 14 always writes ArrayBufferView flags varint (e.g. RAB / length-tracking bits).
      readU32Varint();
    }
    if (byteOffset > buffer.byteLength || byteLength > buffer.byteLength - byteOffset) {
      throw makeV8Error("array_buffer_view_out_of_bounds");
    }
    const elemSize = Ctor.BYTES_PER_ELEMENT || 1;
    if (byteOffset % elemSize !== 0 || byteLength % elemSize !== 0) {
      throw makeV8Error("array_buffer_view_misaligned");
    }
    chargeAllocUnits(1 + byteLength);
    const result = Ctor === DataView
      ? new DataView(buffer, byteOffset, byteLength)
      : new Ctor(buffer, byteOffset, byteLength / elemSize);
    objects.push(result);
    return result;
  }

  function readValue(depth) {
    if (depth > MAX_V8_DEPTH) {
      throw makeV8Error("max_depth_exceeded");
    }
    skipPadding();
    if (pos >= v8End) {
      throw makeV8Error("unexpected_eof");
    }
    const tag = bytes[pos++];

    switch (tag) {
      case 0x5f: // '_' Undefined
        return undefined;
      case 0x30: // '0' Null
        return null;
      case 0x54: // 'T' True
        return true;
      case 0x46: // 'F' False
        return false;
      case 0x2d: // '-' TheHole (only valid inside BeginDenseJSArray element slots)
        throw makeV8Error("unexpected_the_hole");

      case 0x49: { // 'I' Int32 (zigzag varint)
        const raw = readU32Varint();
        return (raw >>> 1) ^ -(raw & 1);
      }

      case 0x55: // 'U' Uint32 (varint)
        return readU32Varint();

      case 0x4e: { // 'N' Double (float64 LE)
        if (pos + 8 > v8End) {
          throw makeV8Error("truncated_double");
        }
        const num = view.getFloat64(pos, true);
        pos += 8;
        return num;
      }

      case 0x5a: { // 'Z' BigInt
        const bitfield = readU32Varint();
        const negative = (bitfield & 1) === 1;
        const byteLen = bitfield >>> 1;
        if (byteLen > MAX_V8_ALLOC_BYTES || byteLen > v8End - pos) {
          throw makeV8Error("bigint_out_of_bounds");
        }
        chargeAllocUnits(1 + byteLen);
        let val = 0n;
        for (let i = byteLen - 1; i >= 0; i--) {
          val = (val << 8n) | BigInt(bytes[pos + i]);
        }
        pos += byteLen;
        return negative ? -val : val;
      }

      case 0x22: { // '"' OneByteString (Latin-1)
        const byteLen = readU32Varint();
        if (byteLen > MAX_V8_ALLOC_BYTES || byteLen > v8End - pos) {
          throw makeV8Error("string_out_of_bounds");
        }
        chargeAllocUnits(1 + byteLen);
        const str = decodeLatin1Bytes(bytes.subarray(pos, pos + byteLen));
        pos += byteLen;
        return str;
      }

      case 0x63: { // 'c' TwoByteString (UTF-16LE)
        const byteLen = readU32Varint();
        if (byteLen % 2 !== 0 || byteLen > MAX_V8_ALLOC_BYTES || byteLen > v8End - pos) {
          throw makeV8Error("twobyte_string_out_of_bounds");
        }
        chargeAllocUnits(1 + byteLen);
        const str = decodeUtf16CodeUnitsLE(bytes.subarray(pos, pos + byteLen));
        if (str === null) {
          throw makeV8Error("twobyte_string_out_of_bounds");
        }
        pos += byteLen;
        return str;
      }

      case 0x53: { // 'S' Utf8String
        const byteLen = readU32Varint();
        if (byteLen > MAX_V8_ALLOC_BYTES || byteLen > v8End - pos) {
          throw makeV8Error("utf8_string_out_of_bounds");
        }
        chargeAllocUnits(1 + byteLen);
        const str = UTF8_DECODER.decode(bytes.subarray(pos, pos + byteLen));
        pos += byteLen;
        return str;
      }

      case 0x44: { // 'D' Date (float64 LE ms)
        if (pos + 8 > v8End) {
          throw makeV8Error("truncated_date");
        }
        chargeAllocUnits(1);
        const ms = view.getFloat64(pos, true);
        pos += 8;
        const date = new Date(ms);
        objects.push(date);
        return date;
      }

      case 0x52: { // 'R' RegExp (V8 <12 raw UTF-8 pattern, V8 >=12 tagged string + flags varint)
        let pattern;
        if (v8Version > 0 && v8Version < 12) {
          const patLen = readU32Varint();
          if (patLen > MAX_V8_ALLOC_BYTES || patLen > v8End - pos) {
            throw makeV8Error("regexp_pattern_out_of_bounds");
          }
          chargeAllocUnits(1 + patLen);
          pattern = UTF8_DECODER.decode(bytes.subarray(pos, pos + patLen));
          pos += patLen;
        } else {
          const rawPattern = readValue(depth + 1);
          if (typeof rawPattern !== "string") {
            throw makeV8Error("invalid_regexp_pattern");
          }
          pattern = rawPattern;
          chargeAllocUnits(1);
        }
        const flagBits = readU32Varint();
        // V8 JSRegExp::Flags: 1=g, 2=i, 4=m, 8=y, 16=u, 32=s, 128=d (kHasIndices), 256=v (kUnicodeSets).
        // Bit 6 (64) is V8 internal kLinear; reject unknown/internal flag bits.
        if ((flagBits & ~0x1bf) !== 0) {
          throw makeV8Error("invalid_regexp_flags");
        }
        let flags = "";
        if (flagBits & 1) flags += "g";
        if (flagBits & 2) flags += "i";
        if (flagBits & 4) flags += "m";
        if (flagBits & 8) flags += "y";
        if (flagBits & 16) flags += "u";
        if (flagBits & 32) flags += "s";
        if (flagBits & 128) flags += "d";
        if (flagBits & 256) flags += "v";
        const regex = new RegExp(pattern, flags);
        objects.push(regex);
        return regex;
      }

      case 0x6f: { // 'o' BeginJSObject
        chargeAllocUnits(1);
        const obj = {};
        const id = objects.length;
        objects.push(obj);
        activeIds.add(id);
        try {
          let count = 0;
          const seenKeys = new Set();
          while (true) {
            skipPadding();
            if (pos >= v8End) {
              throw makeV8Error("truncated_object");
            }
            if (bytes[pos] === 0x7b) { // '{' EndJSObject
              pos += 1;
              const declaredProps = readU32Varint();
              if (declaredProps !== count) {
                throw makeV8Error("object_property_count_mismatch");
              }
              break;
            }
            if (count >= MAX_V8_COLLECTION_ITEMS) {
              throw makeV8Error("object_too_large");
            }
            chargeAllocUnits(1);
            const k = readValue(depth + 1);
            let keyStr;
            if (typeof k === "string") {
              keyStr = k;
            } else if (typeof k === "number" && Number.isFinite(k)) {
              keyStr = String(k);
              chargeAllocUnits(keyStr.length);
            } else {
              throw makeV8Error("invalid_object_property_key");
            }
            if (seenKeys.has(keyStr)) {
              throw makeV8Error("duplicate_object_property");
            }
            seenKeys.add(keyStr);
            const v = readValue(depth + 1);
            if (!UNSAFE_KEYS.has(keyStr)) {
              obj[keyStr] = v;
            }
            count += 1;
          }
          return obj;
        } finally {
          activeIds.delete(id);
        }
      }

      case 0x41: { // 'A' BeginDenseJSArray
        const length = readU32Varint();
        if (length > MAX_V8_COLLECTION_ITEMS) {
          throw makeV8Error("array_too_large");
        }
        chargeAllocUnits(1 + length);
        const arr = new Array(length);
        const id = objects.length;
        objects.push(arr);
        activeIds.add(id);
        try {
          for (let i = 0; i < length; i++) {
            skipPadding();
            if (pos >= v8End) {
              throw makeV8Error("truncated_dense_array");
            }
            if (bytes[pos] === 0x2d) { // '-' TheHole
              pos += 1;
              continue;
            }
            arr[i] = readValue(depth + 1);
          }
          let propCount = 0;
          while (true) {
            skipPadding();
            if (pos >= v8End) {
              throw makeV8Error("truncated_dense_array_end");
            }
            if (bytes[pos] === 0x24) { // '$' EndDenseJSArray
              pos += 1;
              const declaredProps = readU32Varint();
              const declaredLen = readU32Varint();
              if (declaredProps !== propCount || declaredLen !== length) {
                throw makeV8Error("dense_array_footer_mismatch");
              }
              break;
            }
            if (propCount >= MAX_V8_COLLECTION_ITEMS) {
              throw makeV8Error("array_properties_too_large");
            }
            chargeAllocUnits(1);
            const k = readValue(depth + 1);
            const v = readValue(depth + 1);
            assignValidatedArrayProperty(arr, length, k, v, false);
            propCount += 1;
          }
          return arr;
        } finally {
          activeIds.delete(id);
        }
      }

      case 0x61: { // 'a' BeginSparseJSArray
        const length = readU32Varint();
        if (length > MAX_V8_COLLECTION_ITEMS) {
          throw makeV8Error("sparse_array_too_large");
        }
        chargeAllocUnits(1 + length);
        const arr = new Array(length);
        const id = objects.length;
        objects.push(arr);
        activeIds.add(id);
        try {
          let count = 0;
          while (true) {
            skipPadding();
            if (pos >= v8End) {
              throw makeV8Error("truncated_sparse_array");
            }
            if (bytes[pos] === 0x40) { // '@' EndSparseJSArray
              pos += 1;
              const declaredProps = readU32Varint();
              const declaredLen = readU32Varint();
              if (declaredProps !== count || declaredLen !== length) {
                throw makeV8Error("sparse_array_footer_mismatch");
              }
              break;
            }
            if (count >= MAX_V8_COLLECTION_ITEMS) {
              throw makeV8Error("sparse_array_properties_too_large");
            }
            chargeAllocUnits(1);
            const k = readValue(depth + 1);
            const v = readValue(depth + 1);
            assignValidatedArrayProperty(arr, length, k, v, true);
            count += 1;
          }
          return arr;
        } finally {
          activeIds.delete(id);
        }
      }

      case 0x3b: { // ';' BeginJSMap
        chargeAllocUnits(1);
        const map = new Map();
        const id = objects.length;
        objects.push(map);
        activeIds.add(id);
        try {
          let count = 0;
          while (true) {
            skipPadding();
            if (pos >= v8End) {
              throw makeV8Error("truncated_map");
            }
            if (bytes[pos] === 0x3a) { // ':' EndJSMap
              pos += 1;
              const declaredEntryCount = readU32Varint();
              if (declaredEntryCount !== count * 2) {
                throw makeV8Error("map_entry_count_mismatch");
              }
              break;
            }
            if (count >= MAX_V8_COLLECTION_ITEMS) {
              throw makeV8Error("map_too_large");
            }
            chargeAllocUnits(1);
            const k = readValue(depth + 1);
            const v = readValue(depth + 1);
            map.set(k, v);
            count += 1;
          }
          return map;
        } finally {
          activeIds.delete(id);
        }
      }

      case 0x27: { // '\'' BeginJSSet
        chargeAllocUnits(1);
        const set = new Set();
        const id = objects.length;
        objects.push(set);
        activeIds.add(id);
        try {
          let count = 0;
          while (true) {
            skipPadding();
            if (pos >= v8End) {
              throw makeV8Error("truncated_set");
            }
            if (bytes[pos] === 0x2c) { // ',' EndJSSet
              pos += 1;
              const declaredSize = readU32Varint();
              if (declaredSize !== count) {
                throw makeV8Error("set_size_mismatch");
              }
              break;
            }
            if (count >= MAX_V8_COLLECTION_ITEMS) {
              throw makeV8Error("set_too_large");
            }
            chargeAllocUnits(1);
            const item = readValue(depth + 1);
            set.add(item);
            count += 1;
          }
          return set;
        } finally {
          activeIds.delete(id);
        }
      }

      case 0x42: { // 'B' ArrayBuffer
        const byteLen = readU32Varint();
        if (byteLen > MAX_V8_ALLOC_BYTES || byteLen > v8End - pos) {
          throw makeV8Error("array_buffer_out_of_bounds");
        }
        chargeAllocUnits(1 + byteLen);
        const ab = bytes.slice(pos, pos + byteLen).buffer;
        pos += byteLen;
        objects.push(ab);
        const savedPos = pos;
        skipPadding();
        if (pos < v8End && bytes[pos] === 0x56) { // 'V' ArrayBufferView
          pos += 1;
          return readArrayBufferView(ab);
        }
        pos = savedPos;
        return ab;
      }

      case 0x5e: { // '^' ObjectReference
        const refId = readU32Varint();
        if (refId >= objects.length) {
          throw makeV8Error("invalid_object_reference");
        }
        if (activeIds.has(refId)) {
          throw makeV8Error("cyclic_reference");
        }
        const target = objects[refId];
        if (target instanceof ArrayBuffer) {
          const savedPos = pos;
          skipPadding();
          if (pos < v8End && bytes[pos] === 0x56) {
            pos += 1;
            return readArrayBufferView(target);
          }
          pos = savedPos;
        }
        return target;
      }

      default:
        throw makeV8Error(`unsupported_tag_0x${tag.toString(16)}`);
    }
  }

  try {
    // Handle optional Blink outer version envelope (0xFF <blinkVersion>)
    // + optional Blink trailer header (0xFE <8-byte offset> <4-byte size>)
    // + optional V8 inner version envelope (0xFF <v8Version>).
    let hasEnvelope = false;
    if (pos < v8End && bytes[pos] === 0xff) {
      hasEnvelope = true;
      pos += 1;
      const firstVersion = readU32Varint();
      if (pos < v8End && bytes[pos] === 0xfe) {
        // Blink kTrailerOffsetTag: 1 tag byte + 8-byte uint64 offset (BE) + 4-byte uint32 size (BE).
        if (pos + 13 > v8End) {
          throw makeV8Error("truncated_blink_trailer_header");
        }
        const trailerOffsetBig = view.getBigUint64(pos + 1, false);
        const trailerSize = view.getUint32(pos + 9, false);
        pos += 13;
        if (trailerSize > 0) {
          const trailerEndBig = trailerOffsetBig + BigInt(trailerSize);
          if (
            trailerOffsetBig < BigInt(pos) ||
            trailerOffsetBig > BigInt(len) ||
            trailerEndBig > BigInt(len)
          ) {
            throw makeV8Error("invalid_blink_trailer_header");
          }
          if (trailerEndBig !== BigInt(len)) {
            throw makeV8Error("trailing_bytes");
          }
          v8End = Number(trailerOffsetBig);
        } else if (trailerOffsetBig !== 0n && trailerOffsetBig !== BigInt(len)) {
          throw makeV8Error("invalid_blink_trailer_header");
        }
      }
      if (pos < v8End && bytes[pos] === 0xff) {
        pos += 1;
        v8Version = readU32Varint();
      } else {
        v8Version = firstVersion;
      }
    }

    const value = readValue(0);
    // Allow at most a single Blink UChar (2-byte) alignment padding zero byte when enveloped.
    if (hasEnvelope && v8End % 2 === 0 && pos + 1 === v8End && bytes[pos] === 0x00) {
      pos += 1;
    }
    if (pos !== v8End) {
      throw makeV8Error("trailing_bytes");
    }
    return { ok: true, value };
  } catch (err) {
    return { ok: false, reason: err?.v8Reason || err?.message || "decode_failed" };
  }
}

// ---------------------------------------------------------------------------
// Chrome IndexedDB Origin Directory & LevelDB Parser
// ---------------------------------------------------------------------------

/**
 * Convert a Chrome IndexedDB directory name (e.g. 'https_example.com_0.indexeddb.leveldb')
 * into a normalized origin URL ('https://example.com'), or null if invalid.
 */
export function chromeOriginDirToOrigin(dirName) {
  if (typeof dirName !== "string") {
    return null;
  }
  if (!dirName || /[\s\0@/\\?#]/u.test(dirName)) {
    return null;
  }
  const suffix = ".indexeddb.leveldb";
  if (!dirName.toLowerCase().endsWith(suffix)) {
    return null;
  }
  const stem = dirName.slice(0, dirName.length - suffix.length);
  const match = /^(https?)_(.+)_(\d+)$/iu.exec(stem);
  if (!match) {
    return null;
  }
  const scheme = match[1].toLowerCase();
  const host = match[2];
  const port = Number(match[3]);
  if (
    !host ||
    /[\s\0@/\\?#]/u.test(host) ||
    (!host.startsWith("[") && host.includes(":")) ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535
  ) {
    return null;
  }
  const isDefaultPort = port === 0 || (scheme === "http" && port === 80) || (scheme === "https" && port === 443);
  const candidate = isDefaultPort ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
  const normalized = normalizeStrictOrigin(candidate);
  if (!normalized || normalized.hostname.toLowerCase() !== host.toLowerCase()) {
    return null;
  }
  return normalized.origin;
}

function decodeIdbIntLE(bytes) {
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > 8) {
    return 0;
  }
  let val = 0n;
  for (let i = bytes.byteLength - 1; i >= 0; i--) {
    val = (val << 8n) | BigInt(bytes[i]);
  }
  const num = Number(val);
  return Number.isSafeInteger(num) ? num : 0;
}

function decodeLittleEndianUint(bytes, offset, length) {
  let val = 0n;
  for (let i = length - 1; i >= 0; i--) {
    val = (val << 8n) | BigInt(bytes[offset + i]);
  }
  const num = Number(val);
  return Number.isSafeInteger(num) ? num : -1;
}

function decodeIdbMetaString(bytes) {
  if (!bytes || bytes.byteLength === 0) {
    return "";
  }
  return decodeUtf16CodeUnitsBE(bytes);
}

function readIdbStringWithLength(bytes, offset) {
  const lenRes = readVarint32(bytes, offset);
  if (!lenRes) return null;
  const byteLen = lenRes.value * 2;
  if (byteLen > MAX_V8_ALLOC_BYTES || byteLen > bytes.byteLength - lenRes.next) {
    return null;
  }
  const value = decodeUtf16CodeUnitsBE(bytes.subarray(lenRes.next, lenRes.next + byteLen));
  if (value === null) {
    return null;
  }
  return { value, next: lenRes.next + byteLen };
}

function decodeIdbKeyPath(bytes) {
  if (!bytes || bytes.byteLength === 0) {
    return null;
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0x00 && bytes[1] === 0x00) {
    const kind = bytes[2];
    if (kind === 0) {
      return null;
    }
    if (kind === 1) {
      const str = readIdbStringWithLength(bytes, 3);
      return str ? str.value : null;
    }
    if (kind === 2) {
      const countRes = readVarint32(bytes, 3);
      if (!countRes || countRes.value > MAX_IDB_ARRAY_ITEMS) {
        return null;
      }
      const arr = [];
      let pos = countRes.next;
      for (let i = 0; i < countRes.value; i++) {
        const str = readIdbStringWithLength(bytes, pos);
        if (!str) return null;
        arr.push(str.value);
        pos = str.next;
      }
      return arr;
    }
  }
  return decodeIdbMetaString(bytes);
}

function decodeIdbKeyAt(bytes, offset, depth) {
  if (depth > MAX_IDB_KEY_DEPTH || offset >= bytes.byteLength) {
    return null;
  }
  const type = bytes[offset++];
  switch (type) {
    case 0x00: // Null
      return { value: null, next: offset };

    case 0x01: { // String (varint charLen + UTF-16BE)
      return readIdbStringWithLength(bytes, offset);
    }

    case 0x02: { // Date (float64 LE ms)
      if (offset + 8 > bytes.byteLength) return null;
      const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
      return { value: new Date(view.getFloat64(0, true)), next: offset + 8 };
    }

    case 0x03: { // Number (float64 LE)
      if (offset + 8 > bytes.byteLength) return null;
      const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
      return { value: view.getFloat64(0, true), next: offset + 8 };
    }

    case 0x04: { // Array
      const lenRes = readVarint32(bytes, offset);
      if (!lenRes || lenRes.value > MAX_IDB_ARRAY_ITEMS) return null;
      const arr = [];
      let pos = lenRes.next;
      for (let i = 0; i < lenRes.value; i++) {
        const elem = decodeIdbKeyAt(bytes, pos, depth + 1);
        if (!elem) return null;
        arr.push(elem.value);
        pos = elem.next;
      }
      return { value: arr, next: pos };
    }

    case 0x06: { // Binary (varint byteLen + raw bytes)
      const lenRes = readVarint32(bytes, offset);
      if (!lenRes || lenRes.value > MAX_V8_ALLOC_BYTES || lenRes.value > bytes.byteLength - lenRes.next) {
        return null;
      }
      const value = bytes.slice(lenRes.next, lenRes.next + lenRes.value);
      return { value, next: lenRes.next + lenRes.value };
    }

    default:
      return null;
  }
}

function isValidIdbKey(key, depth = 0) {
  if (depth > MAX_IDB_KEY_DEPTH) {
    return false;
  }
  if (typeof key === "number") {
    return !Number.isNaN(key);
  }
  if (typeof key === "string") {
    return true;
  }
  if (key instanceof Date) {
    return !Number.isNaN(key.getTime());
  }
  if (key instanceof Uint8Array || key instanceof ArrayBuffer) {
    return true;
  }
  if (Array.isArray(key)) {
    for (let i = 0; i < key.length; i++) {
      if (!isValidIdbKey(key[i], depth + 1)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function isCompressedIdbEnvelope(bytes) {
  return bytes.byteLength >= 2 && bytes[0] === 0xff && (bytes[1] === 0x11 || bytes[1] === 0x12);
}

function unwrapAndDecodeIdbPayload(payload, options = {}) {
  if (!payload || payload.byteLength === 0) {
    return { ok: false, reason: "empty_payload" };
  }

  // Handle Chrome IDB Snappy wrappers prefixed with 0xFF 0x11 or 0xFF 0x12.
  // Snappy decompression is mandatory and failure is strictly terminal.
  if (isCompressedIdbEnvelope(payload)) {
    if (payload.byteLength < 3) {
      return { ok: false, reason: "truncated_compressed_envelope" };
    }
    let lastReason = "compressed_envelope_decode_failed";
    // Try Snappy directly after 0xFF 0x11 / 0xFF 0x12.
    try {
      const decompressed = decompressSnappyBlock(payload.subarray(2));
      if (isCompressedIdbEnvelope(decompressed)) {
        return { ok: false, reason: "nested_compressed_envelope" };
      }
      const decoded = decodeBlinkSerializedValue(decompressed, options);
      if (decoded.ok) {
        return decoded;
      }
      lastReason = decoded.reason || lastReason;
    } catch {
      lastReason = "snappy_decompress_failed";
    }
    // Try Blink compression sub-tag byte (e.g. 0xFF 0x11 0x02 <snappy> or 0xFF 0x12 0x02 <snappy>).
    if (payload.byteLength >= 4 && payload[2] === 0x02) {
      try {
        const decompressed = decompressSnappyBlock(payload.subarray(3));
        if (isCompressedIdbEnvelope(decompressed)) {
          return { ok: false, reason: "nested_compressed_envelope" };
        }
        const decoded = decodeBlinkSerializedValue(decompressed, options);
        if (decoded.ok) {
          return decoded;
        }
        lastReason = decoded.reason || lastReason;
      } catch {
        lastReason = "snappy_decompress_failed";
      }
    }
    // Failure on a recognized compressed wrapper marker is terminal: never fall through to raw Blink.
    return { ok: false, reason: lastReason };
  }

  return decodeBlinkSerializedValue(payload, options);
}

/**
 * Decode a Chromium IndexedDB ObjectStoreData value (optional leading version varint
 * + Blink/V8 or Snappy-wrapped Blink/V8 envelope). Fails closed on recognized
 * versioned or compressed envelopes instead of falling back to unversioned raw V8 decoding.
 */
export function decodeIdbRecordValue(rawValue, options = {}) {
  const bytes = toUint8Array(rawValue);
  if (!bytes || bytes.byteLength === 0) {
    return { ok: false, reason: "empty_value" };
  }

  // 1. Direct recognized Snappy compression envelope (0xFF 0x11 or 0xFF 0x12) at offset 0.
  // Mandatory Snappy decompression; failure is terminal and never stripped as a varint.
  if (isCompressedIdbEnvelope(bytes)) {
    return unwrapAndDecodeIdbPayload(bytes, options);
  }

  const verRes = readVarint64BigInt(bytes, 0);

  // 2. Leading ObjectStoreData record version varint (including multi-byte varints such as
  // [0xFF, 0x01] = 255) followed by a recognized 0xFF envelope (Snappy 0xFF 0x11 / 0xFF 0x12
  // or Blink/V8 0xFF <ver>). Resolve BEFORE direct unversioned Blink decoding and fail closed.
  if (verRes && verRes.next < bytes.byteLength && bytes[verRes.next] === 0xff) {
    return unwrapAndDecodeIdbPayload(bytes.subarray(verRes.next), options);
  }

  // 3. Direct unversioned 0xFF Blink/V8 envelope (e.g. Blink with trailer 0xFE or raw V8 0xFF 0x0F).
  if (bytes[0] === 0xff) {
    return unwrapAndDecodeIdbPayload(bytes, options);
  }

  // 4. Raw un-enveloped V8 payload without version varint.
  const rawDec = decodeBlinkSerializedValue(bytes, options);
  if (rawDec.ok) {
    return rawDec;
  }

  // 5. Final fallback: version-stripped un-enveloped V8 payload.
  if (verRes && verRes.next < bytes.byteLength) {
    const stripped = bytes.subarray(verRes.next);
    const dec = decodeBlinkSerializedValue(stripped, options);
    if (dec.ok) {
      return dec;
    }
  }

  return { ok: false, reason: "idb_value_decode_failed" };
}

function classifyIdbKey(key) {
  if (!key || key.byteLength < 4) {
    return null;
  }

  // Support explicit [0, 0, 0, dbId(>=1), ...] prefix layout (disjoint from Chromium's
  // real KeyPrefix where db=0, os=0 only ever has idx=0).
  if (key.byteLength >= 5 && key[0] === 0 && key[1] === 0 && key[2] === 0 && key[3] >= 1) {
    const dbId = key[3];
    if (key.byteLength >= 7 && key[4] === 50) {
      const osRes = readVarint32(key, 5);
      if (osRes && osRes.next + 1 === key.byteLength) {
        return {
          kind: "objectStoreMeta",
          dbId,
          osId: osRes.value,
          metaType: key[osRes.next],
        };
      }
    }
    if (key.byteLength === 5 && key[4] < 50) {
      return {
        kind: "databaseMeta",
        dbId,
        metaType: key[4],
      };
    }
    if (key.byteLength >= 6 && key[4] >= 1 && key[5] === 1) {
      return {
        kind: "objectStoreData",
        dbId,
        osId: key[4],
        encodedKey: key.subarray(6),
      };
    }
  }

  // Standard Chromium KeyPrefix:
  // firstByte = ((dbBytes - 1) << 5) | ((osBytes - 1) << 2) | (idxBytes - 1).
  const firstByte = key[0];
  const dbBytes = ((firstByte >>> 5) & 0x07) + 1;
  const osBytes = ((firstByte >>> 2) & 0x07) + 1;
  const idxBytes = (firstByte & 0x03) + 1;
  const prefixLen = 1 + dbBytes + osBytes + idxBytes;
  if (prefixLen > key.byteLength) {
    return null;
  }

  const dbId = decodeLittleEndianUint(key, 1, dbBytes);
  const osId = decodeLittleEndianUint(key, 1 + dbBytes, osBytes);
  const idxId = decodeLittleEndianUint(key, 1 + dbBytes + osBytes, idxBytes);
  if (dbId < 0 || osId < 0 || idxId < 0) {
    return null;
  }

  const rest = key.subarray(prefixLen);

  // GlobalMetadata (db=0, os=0, idx=0).
  if (dbId === 0 && osId === 0 && idxId === 0) {
    if (rest.byteLength >= 1 && rest[0] === 201) {
      return { kind: "globalDatabaseName", rest: rest.subarray(1) };
    }
    return { kind: "globalMeta", rest };
  }

  // DatabaseMetaData or ObjectStoreMetaData (db>0, os=0, idx=0).
  if (dbId > 0 && osId === 0 && idxId === 0) {
    if (rest.byteLength === 0) {
      return null;
    }
    if (rest[0] === 50) {
      const osRes = readVarint32(rest, 1);
      if (osRes && osRes.next < rest.byteLength) {
        return {
          kind: "objectStoreMeta",
          dbId,
          osId: osRes.value,
          metaType: rest[osRes.next],
        };
      }
      return null;
    }
    if (rest[0] < 50) {
      return {
        kind: "databaseMeta",
        dbId,
        metaType: rest[0],
      };
    }
    return null;
  }

  // ObjectStoreData (db>0, os>0, idx=1).
  if (dbId > 0 && osId > 0 && idxId === 1) {
    return {
      kind: "objectStoreData",
      dbId,
      osId,
      encodedKey: rest,
    };
  }

  return null;
}

function getOrCreateDb(dbMap, dbId) {
  let db = dbMap.get(dbId);
  if (!db) {
    db = {
      id: dbId,
      name: "",
      version: 0,
      stores: new Map(),
    };
    dbMap.set(dbId, db);
  }
  return db;
}

function getOrCreateStore(db, osId) {
  let store = db.stores.get(osId);
  if (!store) {
    store = {
      id: osId,
      name: "",
      keyPath: null,
      hasKeyPath: null,
      autoIncrement: false,
      records: [],
    };
    db.stores.set(osId, store);
  }
  return store;
}

function resolveOriginInput(rawOrigin) {
  if (typeof rawOrigin !== "string" || rawOrigin.length === 0) {
    return null;
  }
  if (/^https?:\/\//iu.test(rawOrigin)) {
    return normalizeStrictOrigin(rawOrigin);
  }
  const converted = chromeOriginDirToOrigin(rawOrigin);
  if (!converted) {
    return null;
  }
  return normalizeStrictOrigin(converted);
}

/**
 * Parse Chrome IndexedDB LevelDB directory entries into { indexedDB, stats }.
 */
export function parseChromeIndexedDB(originDirEntries, filterOpts = {}) {
  const indexedDB = {};
  let totalDatabases = 0;
  let totalRecords = 0;
  let skippedRecords = 0;
  let skippedDomains = 0;

  if (!Array.isArray(originDirEntries)) {
    return {
      indexedDB,
      stats: {
        origins: 0,
        databases: 0,
        records: 0,
        skipped_records: 0,
        skipped_domains: 0,
      },
    };
  }

  for (const dirEntry of originDirEntries) {
    if (!dirEntry || typeof dirEntry !== "object") {
      continue;
    }
    const resolved = resolveOriginInput(dirEntry.origin);
    if (!resolved || UNSAFE_KEYS.has(resolved.origin)) {
      continue;
    }
    if (!domainMatchesFilter(resolved.hostname, filterOpts)) {
      skippedDomains += 1;
      continue;
    }

    const levelDbOpts = filterOpts?.maxDecodedBytes !== undefined
      ? { maxDecodedBytes: filterOpts.maxDecodedBytes }
      : undefined;
    const kvEntries = readLevelDbEntries(dirEntry.files, levelDbOpts);
    const dbMap = new Map();

    for (const { key, value } of kvEntries) {
      const classified = classifyIdbKey(key);
      if (!classified) {
        continue;
      }

      if (classified.kind === "globalDatabaseName") {
        const originPart = readIdbStringWithLength(classified.rest, 0);
        if (!originPart) continue;
        const dbNamePart = readIdbStringWithLength(classified.rest, originPart.next);
        if (!dbNamePart) continue;
        const dbId = decodeIdbIntLE(value);
        if (dbId > 0) {
          const db = getOrCreateDb(dbMap, dbId);
          if (!db.name) {
            db.name = dbNamePart.value;
          }
        }
        continue;
      }

      if (classified.kind === "databaseMeta") {
        const db = getOrCreateDb(dbMap, classified.dbId);
        if (classified.metaType === 1) {
          // DATABASE_NAME
          const decodedName = decodeIdbMetaString(value);
          if (decodedName !== null) {
            db.name = decodedName;
          }
        } else if (classified.metaType === 4) {
          // USER_VERSION
          db.version = decodeIdbIntLE(value);
        }
        continue;
      }

      if (classified.kind === "objectStoreMeta") {
        const db = getOrCreateDb(dbMap, classified.dbId);
        const store = getOrCreateStore(db, classified.osId);
        if (classified.metaType === 0) {
          // NAME
          const decodedName = decodeIdbMetaString(value);
          if (decodedName !== null) {
            store.name = decodedName;
          }
        } else if (classified.metaType === 1) {
          // KEY_PATH
          store.keyPath = decodeIdbKeyPath(value);
        } else if (classified.metaType === 2) {
          // AUTO_INCREMENT
          store.autoIncrement = value.byteLength > 0 && value[0] !== 0;
        } else if (classified.metaType === 6) {
          // HAS_KEY_PATH
          store.hasKeyPath = value.byteLength > 0 && value[0] !== 0;
        }
        continue;
      }

      if (classified.kind === "objectStoreData") {
        const decodedKey = decodeIdbKeyAt(classified.encodedKey, 0, 0);
        if (
          !decodedKey ||
          decodedKey.next !== classified.encodedKey.byteLength ||
          !isValidIdbKey(decodedKey.value)
        ) {
          skippedRecords += 1;
          continue;
        }
        const decodedVal = decodeIdbRecordValue(value);
        if (!decodedVal.ok) {
          skippedRecords += 1;
          continue;
        }
        const db = getOrCreateDb(dbMap, classified.dbId);
        const store = getOrCreateStore(db, classified.osId);
        store.records.push({
          key: decodedKey.value,
          value: decodedVal.value,
        });
        totalRecords += 1;
      }
    }

    const dbs = Array.from(dbMap.values())
      .sort((a, b) => a.id - b.id)
      .map((db) => ({
        name: db.name,
        version: db.version,
        stores: Array.from(db.stores.values())
          .sort((a, b) => a.id - b.id)
          .map((store) => ({
            name: store.name,
            keyPath: store.hasKeyPath === false ? null : store.keyPath,
            autoIncrement: Boolean(store.autoIncrement),
            records: store.records,
          })),
      }));

    if (dbs.length > 0) {
      if (Object.hasOwn(indexedDB, resolved.origin)) {
        indexedDB[resolved.origin].push(...dbs);
      } else {
        indexedDB[resolved.origin] = dbs;
      }
      totalDatabases += dbs.length;
    }
  }

  return {
    indexedDB,
    stats: {
      origins: Object.keys(indexedDB).length,
      databases: totalDatabases,
      records: totalRecords,
      skipped_records: skippedRecords,
      skipped_domains: skippedDomains,
    },
  };
}

// ---------------------------------------------------------------------------
// Chrome Bookmarks JSON Parser
// ---------------------------------------------------------------------------

/**
 * Parse Chrome Bookmarks JSON recursively across bookmark_bar, other, and synced roots.
 * Only http and https URLs are accepted.
 */
export function parseChromeBookmarksJson(jsonText, filterOpts = {}) {
  let doc;
  if (typeof jsonText === "string") {
    try {
      doc = JSON.parse(jsonText);
    } catch {
      return {
        bookmarks: [],
        stats: { total: 0, skipped_domains: 0, skipped_invalid: 1 },
      };
    }
  } else if (jsonText && typeof jsonText === "object") {
    doc = jsonText;
  } else {
    return {
      bookmarks: [],
      stats: { total: 0, skipped_domains: 0, skipped_invalid: 1 },
    };
  }

  const roots = doc?.roots;
  if (!roots || typeof roots !== "object") {
    return {
      bookmarks: [],
      stats: { total: 0, skipped_domains: 0, skipped_invalid: 1 },
    };
  }

  const bookmarks = [];
  let skippedDomains = 0;
  let skippedInvalid = 0;

  function walkNode(node, folderPath, depth) {
    if (!node || typeof node !== "object" || depth > MAX_BOOKMARK_DEPTH) {
      return;
    }
    const type = String(node.type ?? "").toLowerCase();
    if (type === "folder" || Array.isArray(node.children)) {
      const folderName = String(node.name ?? "").trim();
      const nextPath = folderName ? [...folderPath, folderName] : [...folderPath];
      const children = Array.isArray(node.children) ? node.children : [];
      for (const child of children) {
        walkNode(child, nextPath, depth + 1);
      }
      return;
    }
    if (type === "url" || typeof node.url === "string") {
      const rawUrl = String(node.url ?? "").trim();
      let parsedUrl;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        skippedInvalid += 1;
        return;
      }
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        skippedInvalid += 1;
        return;
      }
      if (!domainMatchesFilter(parsedUrl.hostname, filterOpts)) {
        skippedDomains += 1;
        return;
      }
      bookmarks.push({
        title: String(node.name ?? "").trim(),
        url: parsedUrl.href,
        folderPath: [...folderPath],
      });
      return;
    }
    skippedInvalid += 1;
  }

  for (const rootKey of ["bookmark_bar", "other", "synced"]) {
    const rootNode = roots[rootKey];
    if (rootNode && typeof rootNode === "object") {
      const rootName = String(rootNode.name ?? rootKey).trim() || rootKey;
      const children = Array.isArray(rootNode.children) ? rootNode.children : [];
      for (const child of children) {
        walkNode(child, [rootName], 1);
      }
    }
  }

  return {
    bookmarks,
    stats: {
      total: bookmarks.length,
      skipped_domains: skippedDomains,
      skipped_invalid: skippedInvalid,
    },
  };
}
