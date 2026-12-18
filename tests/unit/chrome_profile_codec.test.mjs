import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import v8 from "node:v8";

import {
  CHROME_LINUX_V10_PASSWORD,
  CHROME_LINUX_V10_SALT,
  CHROME_LINUX_V10_IV_BYTE,
  BUILTIN_TRACKER_DOMAINS,
  webkitMicrosToUnixSeconds,
  mapChromeSameSite,
  normalizeDomainPattern,
  domainMatchesFilter,
  deriveChromeLinuxV10Key,
  decryptChromeLinuxV10,
  decodeChromeCookieRow,
  decompressSnappyBlock,
  readLevelDbEntries,
  parseChromeLocalStorage,
  decodeBlinkSerializedValue,
  decodeIdbRecordValue,
  chromeOriginDirToOrigin,
  parseChromeIndexedDB,
  parseChromeBookmarksJson,
} from "../../overlay/browser/components/brandbrowser/core/ChromeProfileCodec.mjs";

const UTF8 = new TextEncoder();

// ---------------------------------------------------------------------------
// Synthetic Binary Builders (WebCrypto v10, Snappy, LevelDB SSTable + WAL, IDB)
// ---------------------------------------------------------------------------

function concatBytes(...parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function encodeVarint32(n) {
  const out = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Uint8Array.from(out);
}

function encodeVarint64(n) {
  const out = [];
  let v = BigInt(n);
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Uint8Array.from(out);
}

function encodeUint32LE(n) {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, n >>> 0, true);
  return buf;
}

function encodeUint64LE(n) {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, BigInt(n), true);
  return buf;
}

function encodeFloat64LE(n) {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setFloat64(0, n, true);
  return buf;
}

function encodeUtf16LE(str) {
  const out = new Uint8Array(str.length * 2);
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    out[i * 2] = code & 0xff;
    out[i * 2 + 1] = (code >>> 8) & 0xff;
  }
  return out;
}

function encodeUtf16BE(str) {
  const out = new Uint8Array(str.length * 2);
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    out[i * 2] = (code >>> 8) & 0xff;
    out[i * 2 + 1] = code & 0xff;
  }
  return out;
}

function snappyLiteral(bytes) {
  const len = bytes.length;
  if (len === 0) return new Uint8Array(0);
  if (len <= 60) {
    return concatBytes(Uint8Array.from([(len - 1) << 2]), bytes);
  }
  if (len <= 256) {
    return concatBytes(Uint8Array.from([60 << 2, (len - 1) & 0xff]), bytes);
  }
  const n = len - 1;
  return concatBytes(Uint8Array.from([61 << 2, n & 0xff, (n >>> 8) & 0xff]), bytes);
}

function snappyCopy1(len, offset) {
  const tag = (((offset >>> 8) & 0x07) << 5) | (((len - 4) & 0x07) << 2) | 0x01;
  return Uint8Array.from([tag, offset & 0xff]);
}

function snappyCopy2(len, offset) {
  const tag = (((len - 1) & 0x3f) << 2) | 0x02;
  return Uint8Array.from([tag, offset & 0xff, (offset >>> 8) & 0xff]);
}

function snappyCopy4(len, offset) {
  const tag = (((len - 1) & 0x3f) << 2) | 0x03;
  return Uint8Array.from([
    tag,
    offset & 0xff,
    (offset >>> 8) & 0xff,
    (offset >>> 16) & 0xff,
    (offset >>> 24) & 0xff,
  ]);
}

function snappyCompress(raw) {
  // Emits valid Snappy stream using literals + back-reference copy-2 when repeating >= 8 bytes.
  const chunks = [encodeVarint32(raw.length)];
  let pos = 0;
  let litStart = 0;
  while (pos < raw.length) {
    let matchedLen = 0;
    let matchedOffset = 0;
    if (pos >= 8 && raw.length - pos >= 8) {
      const searchStart = Math.max(0, pos - 4096);
      for (let cand = pos - 1; cand >= searchStart; cand--) {
        let k = 0;
        while (k < 64 && pos + k < raw.length && raw[cand + k] === raw[pos + k]) {
          k += 1;
        }
        if (k >= 8) {
          matchedLen = k;
          matchedOffset = pos - cand;
          break;
        }
      }
    }
    if (matchedLen >= 8) {
      if (pos > litStart) {
        chunks.push(snappyLiteral(raw.subarray(litStart, pos)));
      }
      chunks.push(snappyCopy2(matchedLen, matchedOffset));
      pos += matchedLen;
      litStart = pos;
    } else {
      pos += 1;
    }
  }
  if (raw.length > litStart) {
    chunks.push(snappyLiteral(raw.subarray(litStart)));
  }
  return concatBytes(...chunks);
}

function buildLevelDbBlock(entries, restartInterval = 2) {
  const parts = [];
  const restarts = [];
  let offset = 0;
  let prevKey = new Uint8Array(0);

  for (let i = 0; i < entries.length; i++) {
    const { key, value } = entries[i];
    let shared = 0;
    if (i % restartInterval === 0) {
      restarts.push(offset);
    } else {
      const maxShared = Math.min(prevKey.length, key.length);
      while (shared < maxShared && prevKey[shared] === key[shared]) {
        shared += 1;
      }
    }
    const nonShared = key.length - shared;
    const entryBytes = concatBytes(
      encodeVarint32(shared),
      encodeVarint32(nonShared),
      encodeVarint32(value.length),
      key.subarray(shared),
      value,
    );
    parts.push(entryBytes);
    offset += entryBytes.length;
    prevKey = key;
  }

  for (const r of restarts) {
    parts.push(encodeUint32LE(r));
  }
  parts.push(encodeUint32LE(restarts.length));
  return concatBytes(...parts);
}

function wrapBlockWithTrailer(rawBlock, compress) {
  const payload = compress ? snappyCompress(rawBlock) : rawBlock;
  const trailer = Uint8Array.from([compress ? 1 : 0, 0xaa, 0xbb, 0xcc, 0xdd]);
  return { payload, full: concatBytes(payload, trailer), size: payload.length };
}

function compareUserKeys(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function buildLevelDbSstable(records, { compress = true, entriesPerBlock = 3, restartInterval = 2 } = {}) {
  const sorted = [...records].sort((a, b) => {
    const cmp = compareUserKeys(a.key, b.key);
    if (cmp !== 0) return cmp;
    return a.seq > b.seq ? -1 : a.seq < b.seq ? 1 : 0;
  });

  const sections = [];
  const indexEntries = [];
  let fileOffset = 0;

  for (let i = 0; i < sorted.length; i += entriesPerBlock) {
    const slice = sorted.slice(i, i + entriesPerBlock);
    const blockEntries = slice.map((r) => ({
      key: concatBytes(r.key, encodeUint64LE((BigInt(r.seq) << 8n) | BigInt(r.type))),
      value: r.value,
    }));
    const rawDataBlock = buildLevelDbBlock(blockEntries, restartInterval);
    const wrapped = wrapBlockWithTrailer(rawDataBlock, compress);
    const handle = concatBytes(encodeVarint64(fileOffset), encodeVarint64(wrapped.size));
    indexEntries.push({
      key: blockEntries[blockEntries.length - 1].key,
      value: handle,
    });
    sections.push(wrapped.full);
    fileOffset += wrapped.full.length;
  }

  // Empty metaindex block.
  const metaOffset = fileOffset;
  const metaWrapped = wrapBlockWithTrailer(buildLevelDbBlock([], 1), false);
  sections.push(metaWrapped.full);
  fileOffset += metaWrapped.full.length;

  // Index block.
  const indexOffset = fileOffset;
  const indexWrapped = wrapBlockWithTrailer(buildLevelDbBlock(indexEntries, 1), compress);
  sections.push(indexWrapped.full);
  fileOffset += indexWrapped.full.length;

  // 48-byte footer.
  const footer = new Uint8Array(48);
  const handles = concatBytes(
    encodeVarint64(metaOffset),
    encodeVarint64(metaWrapped.size),
    encodeVarint64(indexOffset),
    encodeVarint64(indexWrapped.size),
  );
  footer.set(handles, 0);
  new DataView(footer.buffer).setBigUint64(40, 0xdb4775248b80fb57n, true);
  sections.push(footer);

  return concatBytes(...sections);
}

function encodeWriteBatch(baseSeq, ops) {
  const parts = [encodeUint64LE(baseSeq), encodeUint32LE(ops.length)];
  for (const op of ops) {
    if (op.type === 1) {
      parts.push(
        Uint8Array.from([1]),
        encodeVarint32(op.key.length),
        op.key,
        encodeVarint32(op.value.length),
        op.value,
      );
    } else {
      parts.push(
        Uint8Array.from([0]),
        encodeVarint32(op.key.length),
        op.key,
      );
    }
  }
  return concatBytes(...parts);
}

function buildLevelDbWal(batches) {
  const BLOCK_SIZE = 32768;
  const out = [];
  let blockOffset = 0;

  for (const batch of batches) {
    const data = encodeWriteBatch(batch.baseSeq, batch.ops);
    let pos = 0;
    let first = true;
    while (pos < data.length || first) {
      const leftover = BLOCK_SIZE - blockOffset;
      if (leftover < 7) {
        if (leftover > 0) {
          out.push(new Uint8Array(leftover));
        }
        blockOffset = 0;
      }
      const avail = BLOCK_SIZE - blockOffset - 7;
      const fragLen = Math.min(data.length - pos, avail);
      const isLast = pos + fragLen === data.length;
      let recordType;
      if (first && isLast) recordType = 1;
      else if (first) recordType = 2;
      else if (isLast) recordType = 4;
      else recordType = 3;

      const header = new Uint8Array(7);
      const view = new DataView(header.buffer);
      view.setUint32(0, 0x12345678, true);
      view.setUint16(4, fragLen, true);
      header[6] = recordType;
      out.push(header, data.subarray(pos, pos + fragLen));
      blockOffset += 7 + fragLen;
      pos += fragLen;
      first = false;
      if (blockOffset === BLOCK_SIZE) {
        blockOffset = 0;
      }
    }
  }
  return concatBytes(...out);
}

async function synthesizeV10Ciphertext(plaintextStr, { dbVersion = 0, hostKey = "", rawBytes = null } = {}) {
  const key = await deriveChromeLinuxV10Key(globalThis.crypto);
  const iv = new Uint8Array(16).fill(CHROME_LINUX_V10_IV_BYTE);
  let payload = rawBytes ?? UTF8.encode(plaintextStr);
  if (dbVersion >= 24 && hostKey) {
    const hash = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", UTF8.encode(hostKey)));
    payload = concatBytes(hash, payload);
  }
  const encrypted = new Uint8Array(
    await globalThis.crypto.subtle.encrypt({ name: "AES-CBC", iv }, key, payload),
  );
  return concatBytes(UTF8.encode("v10"), encrypted);
}

function encodeIdbStringWithLength(str) {
  return concatBytes(encodeVarint32(str.length), encodeUtf16BE(str));
}

function encodeIdbKeyNumber(num) {
  return concatBytes(Uint8Array.from([0x03]), encodeFloat64LE(num));
}

function encodeIdbKeyDate(ms) {
  return concatBytes(Uint8Array.from([0x02]), encodeFloat64LE(ms));
}

function encodeIdbKeyString(str) {
  return concatBytes(Uint8Array.from([0x01]), encodeIdbStringWithLength(str));
}

function encodeIdbKeyBinary(bytes) {
  return concatBytes(Uint8Array.from([0x06]), encodeVarint32(bytes.length), bytes);
}

function encodeIdbKeyArray(encodedKeys) {
  return concatBytes(Uint8Array.from([0x04]), encodeVarint32(encodedKeys.length), ...encodedKeys);
}

function encodeIdbKeyPathString(path) {
  return concatBytes(Uint8Array.from([0x00, 0x00, 0x01]), encodeIdbStringWithLength(path));
}

function encodeIdbKeyPathArray(paths) {
  return concatBytes(
    Uint8Array.from([0x00, 0x00, 0x02]),
    encodeVarint32(paths.length),
    ...paths.map(encodeIdbStringWithLength),
  );
}

function serializeV8Standard(val) {
  // Use base v8.Serializer (not v8.serialize / DefaultSerializer, which sets
  // treatArrayBufferViewsAsHostObjects(true) and emits Node-specific 0x5c host
  // tags instead of standard Blink/V8 ArrayBuffer + ArrayBufferView tags).
  const serializer = new v8.Serializer();
  serializer.writeHeader();
  serializer.writeValue(val);
  return new Uint8Array(serializer.releaseBuffer());
}

function wrapBlinkV8(val) {
  const v8Bytes = serializeV8Standard(val);
  // Prepend Blink outer version header (0xFF 20).
  return concatBytes(Uint8Array.from([0xff, 20]), v8Bytes);
}

// ---------------------------------------------------------------------------
// 1. Static Hygiene & Export Contract Checks
// ---------------------------------------------------------------------------

test("ChromeProfileCodec.mjs has zero Node built-in imports, Buffer refs, or em-dashes", () => {
  const srcUrl = new URL(
    "../../overlay/browser/components/brandbrowser/core/ChromeProfileCodec.mjs",
    import.meta.url,
  );
  const src = fs.readFileSync(srcUrl, "utf8");
  assert.doesNotMatch(src, /from\s+["']node:/u);
  assert.doesNotMatch(src, /\brequire\s*\(/u);
  assert.doesNotMatch(src, /\bBuffer\b/u);
  assert.doesNotMatch(src, /\u2014|\u2013/u);
});

test("constants and BUILTIN_TRACKER_DOMAINS match contract", () => {
  assert.equal(CHROME_LINUX_V10_PASSWORD, "peanuts");
  assert.equal(CHROME_LINUX_V10_SALT, "saltysalt");
  assert.equal(CHROME_LINUX_V10_IV_BYTE, 0x20);

  assert.ok(Object.isFrozen(BUILTIN_TRACKER_DOMAINS));
  assert.ok(BUILTIN_TRACKER_DOMAINS.length >= 35 && BUILTIN_TRACKER_DOMAINS.length <= 50);
  assert.ok(BUILTIN_TRACKER_DOMAINS.includes("doubleclick.net"));
  assert.ok(BUILTIN_TRACKER_DOMAINS.includes("criteo.com"));
  assert.ok(BUILTIN_TRACKER_DOMAINS.includes("facebook.net"));

  // Must NEVER include login/productivity domains.
  for (const safe of [
    "google.com",
    "bing.com",
    "facebook.com",
    "x.com",
    "linkedin.com",
    "instagram.com",
    "youtube.com",
    "github.com",
    "gitbook.com",
  ]) {
    assert.ok(!BUILTIN_TRACKER_DOMAINS.includes(safe), `tracker list must not contain ${safe}`);
  }
});

// ---------------------------------------------------------------------------
// 2. Timestamps, SameSite, and Domain / Tracker Filtering
// ---------------------------------------------------------------------------

test("webkitMicrosToUnixSeconds converts WebKit timestamps and clamps invalid/pre-epoch values", () => {
  assert.equal(webkitMicrosToUnixSeconds(0), 0);
  assert.equal(webkitMicrosToUnixSeconds(-500), 0);
  assert.equal(webkitMicrosToUnixSeconds(Number.NaN), 0);
  assert.equal(webkitMicrosToUnixSeconds(Number.POSITIVE_INFINITY), 0);
  assert.equal(webkitMicrosToUnixSeconds(null), 0);
  assert.equal(webkitMicrosToUnixSeconds(undefined), 0);
  assert.equal(webkitMicrosToUnixSeconds(1000000), 0); // Year 1601 -> clamped to 0

  // 2026-01-01T00:00:00Z = 1767225600 Unix sec
  const unix2026 = 1767225600;
  const webkit2026 = (unix2026 + 11644473600) * 1e6;
  assert.equal(webkitMicrosToUnixSeconds(webkit2026), unix2026);
  assert.equal(webkitMicrosToUnixSeconds(BigInt(unix2026 + 11644473600) * 1000000n), unix2026);
});

test("mapChromeSameSite maps Chromium ints and strings accurately", () => {
  assert.equal(mapChromeSameSite(-1), "lax");
  assert.equal(mapChromeSameSite(0), "none");
  assert.equal(mapChromeSameSite(1), "lax");
  assert.equal(mapChromeSameSite(2), "strict");
  assert.equal(mapChromeSameSite("no_restriction"), "none");
  assert.equal(mapChromeSameSite("None"), "none");
  assert.equal(mapChromeSameSite("unspecified"), "lax");
  assert.equal(mapChromeSameSite("LAX"), "lax");
  assert.equal(mapChromeSameSite("strict"), "strict");
  assert.equal(mapChromeSameSite("2"), "strict");
  assert.equal(mapChromeSameSite(null), "lax");
});

test("normalizeDomainPattern and domainMatchesFilter enforce allowlist/denylist/tracker precedence", () => {
  assert.equal(normalizeDomainPattern("  *.Sub.Example.COM. "), "sub.example.com");
  assert.equal(normalizeDomainPattern("..example.com"), "example.com");
  assert.equal(normalizeDomainPattern(""), "");

  // Default allows valid host, rejects empty.
  assert.equal(domainMatchesFilter("app.example.com"), true);
  assert.equal(domainMatchesFilter(""), false);

  // Suffix boundary check (notexample.com must not match example.com).
  assert.equal(domainMatchesFilter("sub.example.com", { includeDomains: ["*.example.com"] }), true);
  assert.equal(domainMatchesFilter("example.com", { includeDomains: [".example.com"] }), true);
  assert.equal(domainMatchesFilter("notexample.com", { includeDomains: ["example.com"] }), false);

  // Denylist wins over allowlist.
  assert.equal(
    domainMatchesFilter("admin.example.com", {
      includeDomains: ["example.com"],
      excludeDomains: ["admin.example.com"],
    }),
    false,
  );
  assert.equal(
    domainMatchesFilter("app.example.com", {
      includeDomains: ["example.com"],
      excludeDomains: ["admin.example.com"],
    }),
    true,
  );

  // skipTrackers blocks tracker suffixes, keeps productivity/login domains.
  assert.equal(domainMatchesFilter("stats.g.doubleclick.net", { skipTrackers: true }), false);
  assert.equal(domainMatchesFilter("connect.facebook.net", { skipTrackers: true }), false);
  assert.equal(domainMatchesFilter("www.facebook.com", { skipTrackers: true }), true);
  assert.equal(domainMatchesFilter("accounts.google.com", { skipTrackers: true }), true);
  assert.equal(domainMatchesFilter("github.com", { skipTrackers: true }), true);

  // Explicit includeDomains overrides skipTrackers, while excludeDomains still wins.
  assert.equal(
    domainMatchesFilter("ad.doubleclick.net", {
      includeDomains: ["doubleclick.net"],
      skipTrackers: true,
    }),
    true,
  );
  assert.equal(
    domainMatchesFilter("ad.doubleclick.net", {
      includeDomains: ["doubleclick.net"],
      excludeDomains: ["ad.doubleclick.net"],
      skipTrackers: true,
    }),
    false,
  );
});

// ---------------------------------------------------------------------------
// 3. Chrome Linux v10 Cookie Decryption & Cookie Row Decoding
// ---------------------------------------------------------------------------

test("decryptChromeLinuxV10 decrypts pre-v24, DB v24 SHA-256 host prefix, plaintext, v11 skip, and corrupt data", async () => {
  const key = await deriveChromeLinuxV10Key(globalThis.crypto);

  // Empty input.
  assert.deepStrictEqual(await decryptChromeLinuxV10(new Uint8Array(0), { key }), { ok: true, value: "" });

  // Pre-v24 v10 cookie.
  const encPre24 = await synthesizeV10Ciphertext("session_token_abc123", { dbVersion: 23 });
  assert.deepStrictEqual(
    await decryptChromeLinuxV10(encPre24, { key, dbVersion: 23, hostKey: ".example.com" }),
    { ok: true, value: "session_token_abc123" },
  );

  // Array and ArrayBuffer inputs also accepted.
  assert.deepStrictEqual(
    await decryptChromeLinuxV10(Array.from(encPre24), { dbVersion: 23 }),
    { ok: true, value: "session_token_abc123" },
  );
  assert.deepStrictEqual(
    await decryptChromeLinuxV10(encPre24.buffer.slice(encPre24.byteOffset, encPre24.byteOffset + encPre24.byteLength)),
    { ok: true, value: "session_token_abc123" },
  );

  // DB v24 cookie with 32-byte SHA-256(host_key) prefix + UTF-8 value.
  const encV24 = await synthesizeV10Ciphertext("v24_secret_val_é", {
    dbVersion: 24,
    hostKey: ".app.example.com",
  });
  assert.deepStrictEqual(
    await decryptChromeLinuxV10(encV24, { key, dbVersion: 24, hostKey: ".app.example.com" }),
    { ok: true, value: "v24_secret_val_é" },
  );

  // DB v24 cookie with empty value (only 32-byte SHA-256 host prefix).
  const encV24Empty = await synthesizeV10Ciphertext("", {
    dbVersion: 24,
    hostKey: ".empty.example.com",
  });
  assert.deepStrictEqual(
    await decryptChromeLinuxV10(encV24Empty, { key, dbVersion: 24, hostKey: ".empty.example.com" }),
    { ok: true, value: "" },
  );

  // DB v24 host hash mismatch fails safely (never leaks garbled hash bytes).
  const mismatch = await decryptChromeLinuxV10(encV24, { key, dbVersion: 24, hostKey: ".wrong.example.com" });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, "v24_host_hash_mismatch");

  // DB v24 unprefixed clean UTF-8 string >= 32 bytes still returns clean UTF-8.
  const cleanLongVal = "clean_unprefixed_ascii_cookie_value_over_32_bytes";
  const encUnprefixed = await synthesizeV10Ciphertext(cleanLongVal, { dbVersion: 23 });
  assert.deepStrictEqual(
    await decryptChromeLinuxV10(encUnprefixed, { key, dbVersion: 24, hostKey: ".example.com" }),
    { ok: true, value: cleanLongVal },
  );

  // v11 OS keyring graceful skip.
  const v11Bytes = concatBytes(UTF8.encode("v11"), new Uint8Array(16).fill(0x42));
  assert.deepStrictEqual(
    await decryptChromeLinuxV10(v11Bytes, { key, dbVersion: 24, hostKey: ".example.com" }),
    { ok: false, reason: "v11_keyring_unsupported" },
  );

  // Plaintext fallback (no v10/v11 prefix).
  assert.deepStrictEqual(
    await decryptChromeLinuxV10(UTF8.encode("plain_cookie_val")),
    { ok: true, value: "plain_cookie_val" },
  );

  // Corrupt ciphertext & invalid length never throw.
  const badLen = await decryptChromeLinuxV10(concatBytes(UTF8.encode("v10"), new Uint8Array(7)));
  assert.equal(badLen.ok, false);
  const corruptBlock = await decryptChromeLinuxV10(concatBytes(UTF8.encode("v10"), new Uint8Array(16).fill(0xff)), { key });
  assert.equal(corruptBlock.ok, false);
  assert.equal(corruptBlock.reason, "decrypt_failed");
});

test("decryptChromeLinuxV10 passes independent Node crypto v10 KAT without calling deriveChromeLinuxV10Key", async () => {
  // Independently derive Chrome Linux basic-store AES-128-CBC key via node:crypto.
  const rawKey = crypto.pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
  assert.equal(rawKey.toString("hex"), "fd621fe5a2b402539dfa147ca9272778");

  const iv = Buffer.alloc(16, 0x20);

  // 1) Pre-v24 independent encryption KAT.
  const pre24Plain = "independent-kat-cookie-value-2026";
  const cipher1 = crypto.createCipheriv("aes-128-cbc", rawKey, iv);
  const ct1 = Buffer.concat([cipher1.update(pre24Plain, "utf8"), cipher1.final()]);
  const v10Pre24 = new Uint8Array(Buffer.concat([Buffer.from("v10", "ascii"), ct1]));

  // Call decryptChromeLinuxV10 WITHOUT passing a pre-derived key so it uses its own WebCrypto PBKDF2 path.
  const decPre24 = await decryptChromeLinuxV10(v10Pre24, { dbVersion: 23, hostKey: ".kat.example.com" });
  assert.deepStrictEqual(decPre24, { ok: true, value: pre24Plain });

  // 2) DB v24 independent encryption KAT with 32-byte SHA-256(host_key) prefix.
  const hostKey = ".kat.example.com";
  const hostHash = crypto.createHash("sha256").update(hostKey, "utf8").digest();
  const v24Plain = "kat-v24-secret-utf8-✓";
  const cipher2 = crypto.createCipheriv("aes-128-cbc", rawKey, iv);
  const ct2 = Buffer.concat([
    cipher2.update(Buffer.concat([hostHash, Buffer.from(v24Plain, "utf8")])),
    cipher2.final(),
  ]);
  const v10V24 = new Uint8Array(Buffer.concat([Buffer.from("v10", "ascii"), ct2]));

  const decV24 = await decryptChromeLinuxV10(v10V24, { dbVersion: 24, hostKey });
  assert.deepStrictEqual(decV24, { ok: true, value: v24Plain });
});

test("decodeChromeCookieRow handles v10/v24, session persistence, expiry, v11 skip, and domain filtering", async () => {
  const key = await deriveChromeLinuxV10Key(globalThis.crypto);
  const nowSec = 1767225600; // 2026-01-01T00:00:00Z
  const futureWebkit = (nowSec + 86400 + 11644473600) * 1e6;
  const pastWebkit = (nowSec - 60 + 11644473600) * 1e6;

  // Valid v24 encrypted cookie.
  const encVal = await synthesizeV10Ciphertext("jwt.payload.sig", {
    dbVersion: 24,
    hostKey: ".portal.example.com",
  });
  const res = await decodeChromeCookieRow(
    {
      host_key: ".portal.example.com",
      name: "sid",
      value: "",
      encrypted_value: encVal,
      path: "/app",
      expires_utc: futureWebkit,
      is_secure: 1,
      is_httponly: 1,
      samesite: 2,
      has_expires: 1,
      source_scheme: 2,
    },
    { key, dbVersion: 24, nowSec, filter: { skipTrackers: true } },
  );
  assert.deepStrictEqual(res, {
    ok: true,
    cookie: {
      host: ".portal.example.com",
      name: "sid",
      value: "jwt.payload.sig",
      path: "/app",
      isSecure: true,
      isHttpOnly: true,
      sameSite: "strict",
      expiry: nowSec + 86400,
      isSession: false,
      scheme: "https",
    },
  });

  // Expired non-session cookie skipped.
  const expiredRes = await decodeChromeCookieRow(
    {
      host_key: "portal.example.com",
      name: "old",
      value: "x",
      expires_utc: pastWebkit,
      has_expires: 1,
      is_secure: 0,
      is_httponly: 0,
      samesite: -1,
      source_scheme: 1,
    },
    { nowSec },
  );
  assert.deepStrictEqual(expiredRes, { ok: false, skipped: true, reason: "expired" });

  // Session cookie with persistSessionCookies=true vs false.
  const sessionRow = {
    host_key: "app.example.com",
    name: "csrf",
    value: "tok",
    expires_utc: 0,
    has_expires: 0,
    is_secure: 0,
    is_httponly: 0,
    samesite: 0,
    source_scheme: 0,
  };
  const persisted = await decodeChromeCookieRow(sessionRow, { nowSec, persistSessionCookies: true });
  assert.equal(persisted.ok, true);
  assert.equal(persisted.cookie.isSession, false);
  assert.equal(persisted.cookie.expiry, nowSec + 30 * 24 * 3600);
  assert.equal(persisted.cookie.sameSite, "none");
  assert.equal(persisted.cookie.scheme, "http");

  const keptSession = await decodeChromeCookieRow(sessionRow, { nowSec, persistSessionCookies: false });
  assert.equal(keptSession.ok, true);
  assert.equal(keptSession.cookie.isSession, true);
  assert.equal(keptSession.cookie.expiry, 0);

  // v11 cookie gracefully skipped.
  const v11Res = await decodeChromeCookieRow(
    {
      host_key: "app.example.com",
      name: "secret",
      value: "",
      encrypted_value: concatBytes(UTF8.encode("v11"), new Uint8Array(16)),
      expires_utc: futureWebkit,
      has_expires: 1,
    },
    { key, nowSec },
  );
  assert.deepStrictEqual(v11Res, { ok: false, skipped: true, reason: "v11_keyring_unsupported" });

  // Tracker domain skipped.
  const trackerRes = await decodeChromeCookieRow(
    {
      host_key: ".doubleclick.net",
      name: "IDE",
      value: "ad_id",
      expires_utc: futureWebkit,
      has_expires: 1,
    },
    { nowSec, filter: { skipTrackers: true } },
  );
  assert.deepStrictEqual(trackerRes, { ok: false, skipped: true, reason: "filtered_domain" });
});

// ---------------------------------------------------------------------------
// 4. Snappy Block Decompressor & LevelDB SSTable + WAL Parsing
// ---------------------------------------------------------------------------

test("decompressSnappyBlock handles literals, copy-1/2/4, overlapping RLE, and bounds/zip-bomb guards", () => {
  // Empty block.
  assert.deepStrictEqual(decompressSnappyBlock(Uint8Array.from([0x00])), new Uint8Array(0));

  // Extended literal (> 60 bytes) + Copy-1 + overlapping RLE copy + Copy-2 + Copy-4.
  const headerLit = UTF8.encode("A".repeat(70) + "BCDE"); // 74 bytes
  // Copy-1: repeat last 4 bytes ("BCDE") at offset 4, len 8 (overlapping RLE -> "BCDEBCDE").
  // Copy-2: copy 10 bytes from offset 82 ("AAAA...").
  // Copy-4: copy 6 bytes from offset 10.
  const totalLen = 74 + 8 + 10 + 6;
  const stream = concatBytes(
    encodeVarint32(totalLen),
    snappyLiteral(headerLit),
    snappyCopy1(8, 4),
    snappyCopy2(10, 82),
    snappyCopy4(6, 10),
  );
  const decoded = decompressSnappyBlock(stream);
  assert.equal(decoded.length, totalLen);
  const expected =
    "A".repeat(70) +
    "BCDE" +
    "BCDEBCDE" +
    "A".repeat(10) +
    "A".repeat(6);
  assert.equal(new TextDecoder().decode(decoded), expected);

  // Zip-bomb (> 32 MiB uncompressed length varint) rejected before allocation.
  const zipBomb = encodeVarint32(64 * 1024 * 1024);
  assert.throws(() => decompressSnappyBlock(zipBomb), /32 MiB/u);

  // Invalid copy offset (0 or > outPos) rejected.
  const badCopy = concatBytes(encodeVarint32(8), snappyLiteral(UTF8.encode("abcd")), snappyCopy1(4, 100));
  assert.throws(() => decompressSnappyBlock(badCopy), /offset out of bounds/u);

  // Truncated literal rejected.
  const truncated = concatBytes(encodeVarint32(10), Uint8Array.from([9 << 2, 0x41, 0x42]));
  assert.throws(() => decompressSnappyBlock(truncated), /out of input bounds/u);
});

test("readLevelDbEntries merges Snappy SSTables and fragmented WAL logs by sequence number", () => {
  // SSTable with Snappy compression and prefix-compressed restart entries.
  const sst1 = buildLevelDbSstable(
    [
      { key: UTF8.encode("alpha:1"), value: UTF8.encode("sst-v1"), seq: 10n, type: 1 },
      { key: UTF8.encode("alpha:2"), value: UTF8.encode("to-be-overwritten"), seq: 11n, type: 1 },
      { key: UTF8.encode("alpha:3"), value: UTF8.encode("to-be-deleted"), seq: 12n, type: 1 },
      { key: UTF8.encode("alpha:4"), value: UTF8.encode("newer-in-sst"), seq: 50n, type: 1 },
    ],
    { compress: true, entriesPerBlock: 2, restartInterval: 2 },
  );

  // Uncompressed .sst file adding another key.
  const sst2 = buildLevelDbSstable(
    [
      { key: UTF8.encode("beta:1"), value: UTF8.encode("from-uncompressed-sst"), seq: 15n, type: 1 },
    ],
    { compress: false },
  );

  // Large value (> 70 KiB) in WAL forces FIRST + MIDDLE + LAST fragmentation across 32 KiB blocks.
  const bigVal = UTF8.encode("Z".repeat(70000));
  const wal = buildLevelDbWal([
    {
      baseSeq: 20n,
      ops: [
        { type: 1, key: UTF8.encode("alpha:2"), value: UTF8.encode("wal-updated") },
        { type: 0, key: UTF8.encode("alpha:3") }, // delete seq 21 > sst seq 12
        { type: 1, key: UTF8.encode("gamma:big"), value: bigVal },
      ],
    },
    {
      // Stale WAL record (seq 5 < sst seq 50) must NOT overwrite newer SSTable entry.
      baseSeq: 5n,
      ops: [
        { type: 1, key: UTF8.encode("alpha:4"), value: UTF8.encode("stale-wal") },
      ],
    },
  ]);

  // Include a corrupt SSTable and corrupt WAL to verify resilience.
  const fileMap = new Map([
    ["000001.ldb", sst1],
    ["000002.sst", sst2],
    ["000003.log", wal],
    ["000004.ldb", UTF8.encode("corrupt sstable bytes")],
    ["000005.log", Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x09])],
    ["CURRENT", UTF8.encode("MANIFEST-000001\n")],
  ]);

  const entries = readLevelDbEntries(fileMap);
  const asObj = Object.fromEntries(
    entries.map((e) => [new TextDecoder().decode(e.key), new TextDecoder().decode(e.value)]),
  );

  assert.deepStrictEqual(Object.keys(asObj), ["alpha:1", "alpha:2", "alpha:4", "beta:1", "gamma:big"]);
  assert.equal(asObj["alpha:1"], "sst-v1");
  assert.equal(asObj["alpha:2"], "wal-updated");
  assert.equal(asObj["alpha:4"], "newer-in-sst");
  assert.equal(asObj["beta:1"], "from-uncompressed-sst");
  assert.equal(asObj["gamma:big"].length, 70000);
});

test("readLevelDbEntries enforces maxDecodedBytes against shared-prefix amplification and cross-file totals", () => {
  // Single tiny block with 1024-byte base key + 50 shared-prefix entries (~52 KiB reconstructed from ~1.5 KiB on disk).
  const prefix = "K".repeat(1020);
  const ampRecords = [];
  for (let i = 0; i < 51; i++) {
    ampRecords.push({
      key: UTF8.encode(`${prefix}${String(i).padStart(4, "0")}`),
      value: UTF8.encode("v"),
      seq: BigInt(i + 1),
      type: 1,
    });
  }
  const ampSst = buildLevelDbSstable(ampRecords, {
    compress: false,
    entriesPerBlock: 100,
    restartInterval: 100,
  });
  assert.ok(ampSst.length < 4096, "amplification SSTable should be compact on disk");

  // Fails closed with RangeError before allocating beyond small maxDecodedBytes budget.
  assert.throws(
    () => readLevelDbEntries([{ name: "000001.ldb", bytes: ampSst }], { maxDecodedBytes: 4096 }),
    RangeError,
  );

  // Succeeds when given a sufficient budget.
  const allDecoded = readLevelDbEntries([{ name: "000001.ldb", bytes: ampSst }], { maxDecodedBytes: 200000 });
  assert.equal(allDecoded.length, 51);

  // Cumulative budget across SSTable + WAL .log file fails closed when combined bytes exceed budget.
  const sstA = buildLevelDbSstable([
    { key: UTF8.encode("fileA"), value: UTF8.encode("a".repeat(2500)), seq: 1n, type: 1 },
  ]);
  const walB = buildLevelDbWal([
    {
      baseSeq: 2n,
      ops: [
        { type: 1, key: UTF8.encode("walB"), value: UTF8.encode("b".repeat(2500)) },
      ],
    },
  ]);
  assert.equal(readLevelDbEntries([{ name: "000001.ldb", bytes: sstA }], { maxDecodedBytes: 4096 }).length, 1);
  assert.equal(readLevelDbEntries([{ name: "000002.log", bytes: walB }], { maxDecodedBytes: 4096 }).length, 1);
  assert.throws(
    () => readLevelDbEntries([
      { name: "000001.ldb", bytes: sstA },
      { name: "000002.log", bytes: walB },
    ], { maxDecodedBytes: 4096 }),
    RangeError,
  );
  assert.equal(
    readLevelDbEntries([
      { name: "000001.ldb", bytes: sstA },
      { name: "000002.log", bytes: walB },
    ], { maxDecodedBytes: 10000 }).length,
    2,
  );
});

test("readLevelDbEntries parses WAL WriteBatches strictly atomically on corrupt/truncated batches", () => {
  const sst = buildLevelDbSstable([
    { key: UTF8.encode("live-key"), value: UTF8.encode("must-survive"), seq: 1n, type: 1 },
    { key: UTF8.encode("other-key"), value: UTF8.encode("also-survives"), seq: 2n, type: 1 },
  ]);

  function wrapSingleWalRecord(payload) {
    const header = new Uint8Array(7);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x12345678, true);
    view.setUint16(4, payload.length, true);
    header[6] = 1; // FULL record
    return concatBytes(header, payload);
  }

  // Corrupt batch 1: declares 2 ops, op 0 is a valid DELETE of "live-key", op 1 is a truncated PUT.
  const truncatedBatch = concatBytes(
    encodeUint64LE(10n),
    encodeUint32LE(2), // declared count = 2
    Uint8Array.from([0]), encodeVarint32(8), UTF8.encode("live-key"), // valid delete
    Uint8Array.from([1]), encodeVarint32(4), UTF8.encode("part"), encodeVarint32(50), UTF8.encode("ab"), // truncated value
  );

  // Corrupt batch 2: declares 1 op (valid DELETE of "other-key") but has 1 trailing garbage byte.
  const trailingByteBatch = concatBytes(
    encodeUint64LE(20n),
    encodeUint32LE(1), // declared count = 1
    Uint8Array.from([0]), encodeVarint32(9), UTF8.encode("other-key"),
    Uint8Array.from([0xff]), // unexpected trailing byte
  );

  const wal = concatBytes(
    wrapSingleWalRecord(truncatedBatch),
    wrapSingleWalRecord(trailingByteBatch),
  );

  const entries = readLevelDbEntries([
    { name: "000001.ldb", bytes: sst },
    { name: "000002.log", bytes: wal },
  ]);
  const asObj = Object.fromEntries(
    entries.map((e) => [new TextDecoder().decode(e.key), new TextDecoder().decode(e.value)]),
  );
  assert.deepStrictEqual(asObj, {
    "live-key": "must-survive",
    "other-key": "also-survives",
  });
});

// ---------------------------------------------------------------------------
// 5. Chrome Local Storage Parser
// ---------------------------------------------------------------------------

test("parseChromeLocalStorage decodes UTF-8 and UTF-16LE keys/values, applies WAL and domain filter", () => {
  const lsKeyUtf8 = (origin, k) => concatBytes(UTF8.encode(`_${origin}`), Uint8Array.from([0x00, 0x01]), UTF8.encode(k));
  const lsKeyUtf16 = (origin, k) => concatBytes(UTF8.encode(`_${origin}`), Uint8Array.from([0x00, 0x00]), encodeUtf16LE(k));
  const lsValUtf8 = (v) => concatBytes(Uint8Array.from([0x01]), UTF8.encode(v));
  const lsValUtf16 = (v) => concatBytes(Uint8Array.from([0x00]), encodeUtf16LE(v));

  const sst = buildLevelDbSstable([
    { key: UTF8.encode("VERSION"), value: UTF8.encode("1"), seq: 1n, type: 1 },
    { key: UTF8.encode("META:https://app.example.com"), value: Uint8Array.from([0x08, 0x01]), seq: 2n, type: 1 },
    { key: lsKeyUtf8("https://app.example.com", "theme"), value: lsValUtf8("light"), seq: 3n, type: 1 },
    { key: lsKeyUtf16("https://app.example.com", "badge_★"), value: lsValUtf16("héllo 🚀"), seq: 4n, type: 1 },
    { key: lsKeyUtf8("https://app.example.com", "temp"), value: lsValUtf8("remove-me"), seq: 5n, type: 1 },
    { key: lsKeyUtf8("https://ads.doubleclick.net", "uid"), value: lsValUtf8("tracker-123"), seq: 6n, type: 1 },
    { key: lsKeyUtf8("https://app.example.com", "__proto__"), value: lsValUtf8("polluted"), seq: 7n, type: 1 },
  ]);

  const wal = buildLevelDbWal([
    {
      baseSeq: 10n,
      ops: [
        { type: 1, key: lsKeyUtf8("https://app.example.com", "theme"), value: lsValUtf8("dark") },
        { type: 0, key: lsKeyUtf8("https://app.example.com", "temp") },
      ],
    },
  ]);

  const result = parseChromeLocalStorage(
    [
      { name: "000010.ldb", bytes: sst },
      { name: "000011.log", bytes: wal },
    ],
    { skipTrackers: true },
  );

  assert.deepStrictEqual(result.localStorage, {
    "https://app.example.com": {
      theme: "dark",
      "badge_★": "héllo 🚀",
    },
  });
  assert.equal(result.stats.origins, 1);
  assert.equal(result.stats.keys, 2);
  assert.equal(result.stats.skipped_domains, 1);
  assert.equal(result.stats.skipped_entries, 3); // VERSION, META:..., __proto__
});

test("parseChromeLocalStorage skips third-party partitioned storage keys instead of polluting first-party storage", () => {
  const lsKeyUtf8 = (origin, k) => concatBytes(UTF8.encode(`_${origin}`), Uint8Array.from([0x00, 0x01]), UTF8.encode(k));
  const lsKeyUtf16 = (origin, k) => concatBytes(UTF8.encode(`_${origin}`), Uint8Array.from([0x00, 0x00]), encodeUtf16LE(k));
  const lsValUtf8 = (v) => concatBytes(Uint8Array.from([0x01]), UTF8.encode(v));
  const lsValUtf16 = (v) => concatBytes(Uint8Array.from([0x00]), encodeUtf16LE(v));

  const sst = buildLevelDbSstable([
    {
      key: lsKeyUtf8("https://app.example", "token"),
      value: lsValUtf8("first-party-secret"),
      seq: 1n,
      type: 1,
    },
    {
      // UTF-16LE leading U+FEFF must be preserved (ignoreBOM: true).
      key: lsKeyUtf16("https://app.example", "\uFEFFA"),
      value: lsValUtf16("\uFEFFB"),
      seq: 2n,
      type: 1,
    },
    {
      // Partitioned third-party StorageKey with '^' must NOT overwrite first-party key or create keys under https://app.example.
      key: lsKeyUtf8("https://app.example^0https://other.example", "token"),
      value: lsValUtf8("partitioned-overwrite-attempt"),
      seq: 3n,
      type: 1,
    },
    {
      key: lsKeyUtf8("https://app.example^0https://other.example", "partitioned_only"),
      value: lsValUtf8("should-be-skipped"),
      seq: 4n,
      type: 1,
    },
    {
      // Malformed origins (userinfo, non-root path, leading whitespace) must be rejected.
      key: lsKeyUtf8("https://app.example@other.test/path", "spoof"),
      value: lsValUtf8("bad"),
      seq: 5n,
      type: 1,
    },
    {
      key: lsKeyUtf8("https://app.example/subpath", "pathkey"),
      value: lsValUtf8("bad"),
      seq: 6n,
      type: 1,
    },
    {
      key: lsKeyUtf8(" https://app.example", "wskey"),
      value: lsValUtf8("bad"),
      seq: 7n,
      type: 1,
    },
  ]);

  const result = parseChromeLocalStorage([{ name: "000001.ldb", bytes: sst }]);
  assert.deepStrictEqual(result.localStorage, {
    "https://app.example": {
      token: "first-party-secret",
      "\uFEFFA": "\uFEFFB",
    },
  });
  assert.equal(result.stats.origins, 1);
  assert.equal(result.stats.keys, 2);
  assert.equal(result.stats.skipped_entries, 5);
});

test("parseChromeLocalStorage preserves UTF-8 BOM so BOM-prefixed origins cannot overwrite valid origins", () => {
  const lsKeyUtf8 = (origin, k) => concatBytes(UTF8.encode(`_${origin}`), Uint8Array.from([0x00, 0x01]), UTF8.encode(k));
  const lsValUtf8 = (v) => concatBytes(Uint8Array.from([0x01]), UTF8.encode(v));

  const sst = buildLevelDbSstable([
    {
      key: lsKeyUtf8("https://app.example", "k"),
      value: lsValUtf8("A"),
      seq: 1n,
      type: 1,
    },
    {
      // Leading UTF-8 BOM (0xEF 0xBB 0xBF / \uFEFF) on the key must be preserved rather than overwriting "k".
      key: lsKeyUtf8("https://app.example", "\uFEFFk"),
      value: lsValUtf8("C"),
      seq: 2n,
      type: 1,
    },
    {
      // Invalid UTF-8 origin bytes must fail fatal UTF-8 decoding and be skipped.
      key: concatBytes(Uint8Array.from([0x5f, 0xff, 0xfe, 0x00, 0x01]), UTF8.encode("bad")),
      value: lsValUtf8("X"),
      seq: 3n,
      type: 1,
    },
  ]);

  const wal = buildLevelDbWal([
    {
      baseSeq: 10n,
      ops: [
        {
          // UTF-8 BOM-prefixed origin (\uFEFFhttps://app.example -> 0xEF 0xBB 0xBF ...) MUST NOT
          // have its BOM stripped or overwrite k='A' under https://app.example.
          type: 1,
          key: lsKeyUtf8("\uFEFFhttps://app.example", "k"),
          value: lsValUtf8("B"),
        },
      ],
    },
  ]);

  const result = parseChromeLocalStorage([
    { name: "000001.ldb", bytes: sst },
    { name: "000002.log", bytes: wal },
  ]);

  assert.deepStrictEqual(result.localStorage, {
    "https://app.example": {
      k: "A",
      "\uFEFFk": "C",
    },
  });
  assert.equal(result.stats.origins, 1);
  assert.equal(result.stats.keys, 2);
  assert.equal(result.stats.skipped_entries, 2);
});

// ---------------------------------------------------------------------------
// 6. Blink / V8 SerializedScriptValue Decoder
// ---------------------------------------------------------------------------

test("decodeBlinkSerializedValue decodes Blink+V8 payloads across all JS types and guards hazards", () => {
  // Real V8 wire payloads wrapped in Blink outer envelope (0xFF 20 0xFF 15 ...).
  const sharedSub = { label: "shared" };
  const sampleDate = new Date("2026-06-15T12:34:56.789Z");
  const sampleMap = new Map([["alpha", 1], ["beta", true]]);
  const sampleSet = new Set(["red", "green", 42]);
  const sampleU8 = new Uint8Array([10, 20, 30, 40]);
  const sampleI32 = new Int32Array([-100, 200]);
  const sampleBuf = Uint8Array.from([1, 2, 3, 4]).buffer;

  const complexPayload = {
    undef: undefined,
    nil: null,
    t: true,
    f: false,
    negInt: -12345,
    posInt: 98765,
    dbl: 3.141592653589793,
    oneByte: "ascii-string",
    twoByte: "unicode-日本語-🚀",
    date: sampleDate,
    arr: [1, "two", false, null],
    map: sampleMap,
    set: sampleSet,
    u8: sampleU8,
    i32: sampleI32,
    ab: sampleBuf,
    ref1: sharedSub,
    ref2: sharedSub,
  };

  const decoded = decodeBlinkSerializedValue(wrapBlinkV8(complexPayload));
  assert.equal(decoded.ok, true);
  assert.equal(decoded.value.undef, undefined);
  assert.equal(decoded.value.nil, null);
  assert.equal(decoded.value.t, true);
  assert.equal(decoded.value.f, false);
  assert.equal(decoded.value.negInt, -12345);
  assert.equal(decoded.value.posInt, 98765);
  assert.equal(decoded.value.dbl, 3.141592653589793);
  assert.equal(decoded.value.oneByte, "ascii-string");
  assert.equal(decoded.value.twoByte, "unicode-日本語-🚀");
  assert.ok(decoded.value.date instanceof Date);
  assert.equal(decoded.value.date.getTime(), sampleDate.getTime());
  assert.deepStrictEqual(decoded.value.arr, [1, "two", false, null]);
  assert.ok(decoded.value.map instanceof Map);
  assert.deepStrictEqual(Array.from(decoded.value.map.entries()), [["alpha", 1], ["beta", true]]);
  assert.ok(decoded.value.set instanceof Set);
  assert.deepStrictEqual(Array.from(decoded.value.set.values()), ["red", "green", 42]);
  assert.ok(decoded.value.u8 instanceof Uint8Array);
  assert.deepStrictEqual(Array.from(decoded.value.u8), [10, 20, 30, 40]);
  assert.ok(decoded.value.i32 instanceof Int32Array);
  assert.deepStrictEqual(Array.from(decoded.value.i32), [-100, 200]);
  assert.ok(decoded.value.ab instanceof ArrayBuffer);
  assert.deepStrictEqual(Array.from(new Uint8Array(decoded.value.ab)), [1, 2, 3, 4]);
  assert.strictEqual(decoded.value.ref1, decoded.value.ref2);
  assert.deepStrictEqual(decoded.value.ref1, { label: "shared" });

  // Explicit raw V8 tags: Uint32 'U', Utf8String 'S', Padding '\0', SparseJSArray 'a'/'@'.
  const rawUtf8 = concatBytes(
    Uint8Array.from([0x00, 0x00, 0x53]),
    encodeVarint32(UTF8.encode("café").length),
    UTF8.encode("café"),
  );
  assert.deepStrictEqual(decodeBlinkSerializedValue(rawUtf8), { ok: true, value: "café" });

  const rawUint32 = concatBytes(Uint8Array.from([0x55]), encodeVarint32(3000000000));
  assert.deepStrictEqual(decodeBlinkSerializedValue(rawUint32), { ok: true, value: 3000000000 });

  const sparsePayload = concatBytes(
    Uint8Array.from([0xff, 20, 0xff, 15, 0x61]), // BeginSparseJSArray
    encodeVarint32(50),
    Uint8Array.from([0x55]), encodeVarint32(42),
    Uint8Array.from([0x22, 0x02, 0x68, 0x69]), // "hi"
    Uint8Array.from([0x40]), encodeVarint32(1), encodeVarint32(50), // EndSparseJSArray
  );
  const sparseRes = decodeBlinkSerializedValue(sparsePayload);
  assert.equal(sparseRes.ok, true);
  assert.equal(sparseRes.value.length, 50);
  assert.equal(sparseRes.value[42], "hi");

  // Blink trailer offset header (0xFF 21 0xFE <12 bytes> 0xFF 15 ...).
  const withTrailer = concatBytes(
    Uint8Array.from([0xff, 21, 0xfe]),
    new Uint8Array(12),
    serializeV8Standard({ ok: true }),
  );
  assert.deepStrictEqual(decodeBlinkSerializedValue(withTrailer), { ok: true, value: { ok: true } });

  // Cyclic object reference rejected safely (never infinite recursion).
  const cyclic = {};
  cyclic.self = cyclic;
  const cyclicRes = decodeBlinkSerializedValue(wrapBlinkV8(cyclic));
  assert.equal(cyclicRes.ok, false);
  assert.equal(cyclicRes.reason, "cyclic_reference");

  // Excessive nesting depth (> 64) rejected safely.
  const nestedOpeners = [];
  for (let i = 0; i < 70; i++) {
    nestedOpeners.push(0x41, 0x01);
  }
  const deepBytes = concatBytes(
    Uint8Array.from([0xff, 15]),
    Uint8Array.from(nestedOpeners),
    Uint8Array.from([0x54]),
  );
  const deepRes = decodeBlinkSerializedValue(deepBytes);
  assert.equal(deepRes.ok, false);
  assert.equal(deepRes.reason, "max_depth_exceeded");

  // Huge array allocation rejected safely.
  const hugeArr = concatBytes(Uint8Array.from([0xff, 15, 0x41]), encodeVarint32(99999999));
  const hugeRes = decodeBlinkSerializedValue(hugeArr);
  assert.equal(hugeRes.ok, false);
  assert.equal(hugeRes.reason, "array_too_large");

  // Unsupported Blink host tag & empty input gracefully fail.
  assert.equal(decodeBlinkSerializedValue(Uint8Array.from([0xff, 20, 0xff, 15, 0x5c, 0x01])).ok, false);
  assert.equal(decodeBlinkSerializedValue(new Uint8Array(0)).ok, false);

  // Valid Blink enveloped payload with single 2-byte alignment zero pad byte succeeds.
  assert.deepStrictEqual(
    decodeBlinkSerializedValue(Uint8Array.from([0xff, 20, 0xff, 15, 0x54, 0x00])),
    { ok: true, value: true },
  );
});

test("decodeBlinkSerializedValue enforces aggregate maxAllocUnits, sparse array key validation, collection counts, and trailing bytes", () => {
  // 1) Outer dense array of sparse arrays hitting aggregate maxAllocUnits (both small custom and default budget).
  const oneSparse = concatBytes(
    Uint8Array.from([0x61]), encodeVarint32(5000), // BeginSparseJSArray len=5000
    Uint8Array.from([0x40]), encodeVarint32(0), encodeVarint32(5000), // EndSparseJSArray
  );
  const outer20 = concatBytes(
    Uint8Array.from([0xff, 20, 0xff, 15, 0x41]), encodeVarint32(20),
    ...Array.from({ length: 20 }, () => oneSparse),
    Uint8Array.from([0x24]), encodeVarint32(0), encodeVarint32(20),
  );
  const customBudgetRes = decodeBlinkSerializedValue(outer20, { maxAllocUnits: 10000 });
  assert.equal(customBudgetRes.ok, false);
  assert.equal(customBudgetRes.reason, "alloc_budget_exceeded");

  const oneHugeSparse = concatBytes(
    Uint8Array.from([0x61]), encodeVarint32(50000),
    Uint8Array.from([0x40]), encodeVarint32(0), encodeVarint32(50000),
  );
  const outerDefaultOverflow = concatBytes(
    Uint8Array.from([0xff, 20, 0xff, 15, 0x41]), encodeVarint32(6),
    ...Array.from({ length: 6 }, () => oneHugeSparse),
    Uint8Array.from([0x24]), encodeVarint32(0), encodeVarint32(6),
  );
  const defaultBudgetRes = decodeBlinkSerializedValue(outerDefaultOverflow);
  assert.equal(defaultBudgetRes.ok, false);
  assert.equal(defaultBudgetRes.reason, "alloc_budget_exceeded");

  // 2) Sparse array length=1 with numeric key 100000 MUST be rejected (cannot grow to 100,001 elements).
  const sparseGrowNumeric = concatBytes(
    Uint8Array.from([0xff, 20, 0xff, 15, 0x61]), encodeVarint32(1),
    Uint8Array.from([0x55]), encodeVarint32(100000),
    Uint8Array.from([0x54]),
    Uint8Array.from([0x40]), encodeVarint32(1), encodeVarint32(1),
  );
  assert.equal(decodeBlinkSerializedValue(sparseGrowNumeric).ok, false);

  // Sparse array with string index >= declaredLen, 'length', '__proto__', 'constructor', 'prototype' all rejected.
  const makeSparseWithStringKey = (keyStr) => {
    const kBytes = UTF8.encode(keyStr);
    return concatBytes(
      Uint8Array.from([0xff, 20, 0xff, 15, 0x61]), encodeVarint32(1),
      Uint8Array.from([0x22]), encodeVarint32(kBytes.length), kBytes,
      Uint8Array.from([0x54]),
      Uint8Array.from([0x40]), encodeVarint32(1), encodeVarint32(1),
    );
  };
  for (const badKey of ["100000", "1", "length", "__proto__", "constructor", "prototype"]) {
    assert.equal(
      decodeBlinkSerializedValue(makeSparseWithStringKey(badKey)).ok,
      false,
      `sparse array key "${badKey}" must be rejected`,
    );
  }

  // 3) Malformed V8 collection counts rejected.
  // Object declares 2 properties when only 1 was serialized.
  const badObjCount = concatBytes(
    Uint8Array.from([0xff, 15, 0x6f, 0x22, 0x01, 0x61, 0x54, 0x7b]),
    encodeVarint32(2),
  );
  assert.equal(decodeBlinkSerializedValue(badObjCount).ok, false);

  // DenseJSArray footer mismatch (declared length != begin length).
  const badDenseFooter = concatBytes(
    Uint8Array.from([0xff, 15, 0x41, 0x01, 0x54, 0x24]),
    encodeVarint32(0),
    encodeVarint32(2),
  );
  assert.equal(decodeBlinkSerializedValue(badDenseFooter).ok, false);

  // SparseJSArray footer mismatch (declared property count != actual).
  const badSparseFooter = concatBytes(
    Uint8Array.from([0xff, 15, 0x61, 0x05, 0x55, 0x01, 0x54, 0x40]),
    encodeVarint32(2),
    encodeVarint32(5),
  );
  assert.equal(decodeBlinkSerializedValue(badSparseFooter).ok, false);

  // Map declares entryCount=1 instead of 2*1=2.
  const badMapCount = concatBytes(
    Uint8Array.from([0xff, 15, 0x3b, 0x22, 0x01, 0x6b, 0x54, 0x3a]),
    encodeVarint32(1),
  );
  assert.equal(decodeBlinkSerializedValue(badMapCount).ok, false);

  // Set declares size=3 when only 1 item was serialized.
  const badSetCount = concatBytes(
    Uint8Array.from([0xff, 15, 0x27, 0x54, 0x2c]),
    encodeVarint32(3),
  );
  assert.equal(decodeBlinkSerializedValue(badSetCount).ok, false);

  // 4) Trailing unconsumed bytes rejected.
  assert.deepStrictEqual(
    decodeBlinkSerializedValue(Uint8Array.from([0xff, 20, 0xff, 15, 0x54, 0x54])),
    { ok: false, reason: "trailing_bytes" },
  );
  assert.deepStrictEqual(
    decodeBlinkSerializedValue(Uint8Array.from([0x54, 0x01])),
    { ok: false, reason: "trailing_bytes" },
  );
  assert.deepStrictEqual(
    decodeBlinkSerializedValue(Uint8Array.from([0x54, 0x00])),
    { ok: false, reason: "trailing_bytes" },
  );
});

test("decodeBlinkSerializedValue rejects object-key coercion, ArrayBuffer/trailer trailing bytes, and maps V8 RegExp d/v flags", () => {
  // 1) JSObject property-key coercion bypass reproducer (array key containing repeated sparse array refs).
  const keyCoercionRepro = [111, 65, 4, 97, 8, 64, 0, 8, 94, 2, 94, 2, 94, 2, 36, 0, 4, 84, 123, 1];
  const keyCoercionTight = decodeBlinkSerializedValue(keyCoercionRepro, { maxAllocUnits: 16 });
  assert.equal(keyCoercionTight.ok, false);
  assert.equal(keyCoercionTight.reason, "invalid_object_property_key");
  assert.equal(decodeBlinkSerializedValue(keyCoercionRepro).ok, false);

  // Reject boolean, null, undefined, NaN, and Infinity JSObject property keys.
  assert.equal(decodeBlinkSerializedValue([0x6f, 0x54, 0x54, 0x7b, 0x01]).ok, false);
  assert.equal(decodeBlinkSerializedValue([0x6f, 0x30, 0x54, 0x7b, 0x01]).ok, false);
  assert.equal(decodeBlinkSerializedValue([0x6f, 0x5f, 0x54, 0x7b, 0x01]).ok, false);
  assert.equal(
    decodeBlinkSerializedValue(concatBytes(Uint8Array.from([0x6f, 0x4e]), encodeFloat64LE(Number.NaN), Uint8Array.from([0x54, 0x7b, 0x01]))).ok,
    false,
  );
  assert.equal(
    decodeBlinkSerializedValue(concatBytes(Uint8Array.from([0x6f, 0x4e]), encodeFloat64LE(Number.POSITIVE_INFINITY), Uint8Array.from([0x54, 0x7b, 0x01]))).ok,
    false,
  );

  // Finite numeric JSObject keys succeed and charge keyStr.length against maxAllocUnits.
  const numericKeyPayload = concatBytes(
    Uint8Array.from([0x6f, 0x55]),
    encodeVarint32(123456789),
    Uint8Array.from([0x54, 0x7b, 0x01]),
  );
  assert.deepStrictEqual(
    decodeBlinkSerializedValue(numericKeyPayload, { maxAllocUnits: 20 }),
    { ok: true, value: { 123456789: true } },
  );
  assert.deepStrictEqual(
    decodeBlinkSerializedValue(numericKeyPayload, { maxAllocUnits: 5 }),
    { ok: false, reason: "alloc_budget_exceeded" },
  );

  // 2) ArrayBuffer lookahead must restore cursor when not followed by ArrayBufferView (0x56).
  assert.deepStrictEqual(
    decodeBlinkSerializedValue([66, 0, 0, 0]),
    { ok: false, reason: "trailing_bytes" },
  );
  assert.deepStrictEqual(
    decodeBlinkSerializedValue([0xff, 15, 0x42, 0, 0x00, 0x00]),
    { ok: false, reason: "trailing_bytes" },
  );
  // ArrayBuffer followed by alignment padding + valid ArrayBufferView (0x56) still decodes.
  const paddedView = decodeBlinkSerializedValue([0x42, 0, 0x00, 0x56, 0x42, 0, 0]);
  assert.equal(paddedView.ok, true);
  assert.ok(paddedView.value instanceof Uint8Array);
  assert.equal(paddedView.value.byteLength, 0);

  // 3) Blink trailer header must end at exact end of buffer; fail closed on trailing garbage or truncation.
  function buildBlinkWithTrailer(trailerOffset, trailerSize, v8Body, trailerPayload) {
    const header = new Uint8Array(15);
    header[0] = 0xff;
    header[1] = 21;
    header[2] = 0xfe;
    const dv = new DataView(header.buffer);
    dv.setBigUint64(3, BigInt(trailerOffset), false);
    dv.setUint32(11, trailerSize >>> 0, false);
    return concatBytes(header, v8Body, trailerPayload);
  }
  const trailerV8Body = Uint8Array.from([0xff, 15, 0x54]); // 3 bytes (header 15 + body 3 = 18)
  const trailerData = Uint8Array.from([0xa0, 0x00, 0x00, 0x00, 0x01]); // 5 bytes
  const validTrailerPayload = buildBlinkWithTrailer(18, 5, trailerV8Body, trailerData);
  assert.deepStrictEqual(decodeBlinkSerializedValue(validTrailerPayload), { ok: true, value: true });

  // Extra trailing garbage byte after declared trailer end MUST be rejected.
  const trailerWithGarbage = concatBytes(validTrailerPayload, Uint8Array.from([0x99]));
  assert.deepStrictEqual(
    decodeBlinkSerializedValue(trailerWithGarbage),
    { ok: false, reason: "trailing_bytes" },
  );

  // Truncated trailer MUST be rejected.
  assert.deepStrictEqual(
    decodeBlinkSerializedValue(validTrailerPayload.subarray(0, validTrailerPayload.length - 1)),
    { ok: false, reason: "invalid_blink_trailer_header" },
  );

  // Out-of-bounds offset with zero trailer size MUST be rejected.
  assert.deepStrictEqual(
    decodeBlinkSerializedValue(buildBlinkWithTrailer(999, 0, trailerV8Body, new Uint8Array(0))),
    { ok: false, reason: "invalid_blink_trailer_header" },
  );

  // 4) UTF-16LE BOM preservation in V8 TwoByteString ('c').
  assert.deepStrictEqual(
    decodeBlinkSerializedValue(Uint8Array.from([0x63, 0x04, 0xff, 0xfe, 0x41, 0x00])),
    { ok: true, value: "\uFEFFA" },
  );

  // 5) V8 RegExp flags bitmask (128 = d, 256 = v) and rejection of unknown flag bits (64, 512).
  const regexD = decodeBlinkSerializedValue(v8.serialize(/a/d));
  assert.equal(regexD.ok, true);
  assert.ok(regexD.value instanceof RegExp);
  assert.equal(regexD.value.source, "a");
  assert.equal(regexD.value.flags, "d");

  const regexV = decodeBlinkSerializedValue(v8.serialize(/a/v));
  assert.equal(regexV.ok, true);
  assert.ok(regexV.value instanceof RegExp);
  assert.equal(regexV.value.source, "a");
  assert.equal(regexV.value.flags, "v");

  const regexCombined = decodeBlinkSerializedValue(v8.serialize(/foo/dgimsu));
  assert.equal(regexCombined.ok, true);
  assert.equal(regexCombined.value.source, "foo");
  assert.equal(regexCombined.value.flags, "dgimsu");

  // Unknown V8 RegExp flag bits (bit 6 = 64 kLinear, bit 9 = 512) MUST be rejected.
  assert.deepStrictEqual(
    decodeBlinkSerializedValue(Uint8Array.from([0xff, 15, 0x52, 0x22, 0x01, 0x61, 64])),
    { ok: false, reason: "invalid_regexp_flags" },
  );
  assert.deepStrictEqual(
    decodeBlinkSerializedValue(concatBytes(Uint8Array.from([0xff, 15, 0x52, 0x22, 0x01, 0x61]), encodeVarint32(512))),
    { ok: false, reason: "invalid_regexp_flags" },
  );
});

test("decodeBlinkSerializedValue rejects standalone V8 Hole outside dense arrays and duplicate JSObject keys", () => {
  // 1) Standalone V8 TheHole (0x2d) MUST fail closed while dense arrays with holes still decode cleanly.
  assert.deepStrictEqual(
    decodeIdbRecordValue([1, 255, 20, 255, 15, 45]),
    { ok: false, reason: "unexpected_the_hole" },
  );
  assert.deepStrictEqual(
    decodeBlinkSerializedValue([0xff, 15, 0x2d]),
    { ok: false, reason: "unexpected_the_hole" },
  );
  // TheHole inside JSObject property value or sparse array MUST also fail closed.
  assert.deepStrictEqual(
    decodeBlinkSerializedValue([0xff, 15, 0x6f, 0x22, 0x01, 0x61, 0x2d, 0x7b, 0x01]),
    { ok: false, reason: "unexpected_the_hole" },
  );
  assert.deepStrictEqual(
    decodeBlinkSerializedValue([0xff, 15, 0x61, 0x02, 0x55, 0x00, 0x2d, 0x40, 0x01, 0x02]),
    { ok: false, reason: "unexpected_the_hole" },
  );

  // Valid dense array with hole ([1, , 3]) MUST still decode cleanly and preserve the hole.
  // eslint-disable-next-line no-sparse-arrays
  const holeyArr = [1, , 3];
  const decodedHoleyV8 = decodeBlinkSerializedValue(v8.serialize(holeyArr));
  assert.equal(decodedHoleyV8.ok, true);
  assert.equal(decodedHoleyV8.value.length, 3);
  assert.equal(decodedHoleyV8.value[0], 1);
  assert.equal(1 in decodedHoleyV8.value, false);
  assert.equal(decodedHoleyV8.value[2], 3);

  const decodedHoleyIdb = decodeIdbRecordValue(concatBytes(Uint8Array.from([0x01]), wrapBlinkV8(holeyArr)));
  assert.equal(decodedHoleyIdb.ok, true);
  assert.equal(decodedHoleyIdb.value.length, 3);
  assert.equal(decodedHoleyIdb.value[0], 1);
  assert.equal(1 in decodedHoleyIdb.value, false);
  assert.equal(decodedHoleyIdb.value[2], 3);

  // Direct dense-array (0x41) Hole wire fixture: [1, , 3] encoded as dense array with 0x2d hole at index 1.
  const decodedDenseHole = decodeBlinkSerializedValue([255, 15, 65, 3, 73, 2, 45, 73, 6, 36, 0, 3]);
  assert.equal(decodedDenseHole.ok, true);
  assert.equal(decodedDenseHole.value.length, 3);
  assert.equal(decodedDenseHole.value[0], 1);
  assert.equal(1 in decodedDenseHole.value, false);
  assert.equal(decodedDenseHole.value[2], 3);

  // 2) Duplicate JSObject property keys MUST fail closed.
  assert.deepStrictEqual(
    decodeBlinkSerializedValue([255, 15, 111, 34, 1, 97, 84, 34, 1, 97, 70, 123, 2]),
    { ok: false, reason: "duplicate_object_property" },
  );
  // Duplicate via string "1" followed by numeric 1 MUST also fail closed.
  assert.deepStrictEqual(
    decodeBlinkSerializedValue([0xff, 15, 0x6f, 0x22, 0x01, 0x31, 0x54, 0x55, 0x01, 0x46, 0x7b, 0x02]),
    { ok: false, reason: "duplicate_object_property" },
  );
});

// ---------------------------------------------------------------------------
// 7. Chrome IndexedDB Origin Mapping & LevelDB Parser
// ---------------------------------------------------------------------------

test("chromeOriginDirToOrigin converts valid directory names and rejects invalid ones", () => {
  assert.equal(chromeOriginDirToOrigin("https_example.com_0.indexeddb.leveldb"), "https://example.com");
  assert.equal(chromeOriginDirToOrigin("http_127.0.0.1_8080.indexeddb.leveldb"), "http://127.0.0.1:8080");
  assert.equal(chromeOriginDirToOrigin("https_sub.site.io_8443.indexeddb.leveldb"), "https://sub.site.io:8443");
  assert.equal(chromeOriginDirToOrigin("https_example.com_443.indexeddb.leveldb"), "https://example.com");
  assert.equal(chromeOriginDirToOrigin("http_example.com_80.indexeddb.leveldb"), "http://example.com");
  assert.equal(chromeOriginDirToOrigin("ftp_example.com_21.indexeddb.leveldb"), null);
  assert.equal(chromeOriginDirToOrigin("not_indexeddb_dir"), null);
  assert.equal(chromeOriginDirToOrigin("https_example.com_99999.indexeddb.leveldb"), null);
  assert.equal(chromeOriginDirToOrigin("../https_example.com_0.indexeddb.leveldb"), null);
  assert.equal(chromeOriginDirToOrigin(""), null);

  // Origin spoofing / injection directory names MUST return null.
  assert.equal(chromeOriginDirToOrigin("https_example.com@other.test_0.indexeddb.leveldb"), null);
  assert.equal(chromeOriginDirToOrigin("https_example.com?foo=1_0.indexeddb.leveldb"), null);
  assert.equal(chromeOriginDirToOrigin("https_example.com#frag_0.indexeddb.leveldb"), null);
  assert.equal(chromeOriginDirToOrigin("https_example.com/path_0.indexeddb.leveldb"), null);
  assert.equal(chromeOriginDirToOrigin("https_example.com\\path_0.indexeddb.leveldb"), null);
  assert.equal(chromeOriginDirToOrigin("https_example.com _0.indexeddb.leveldb"), null);
  assert.equal(chromeOriginDirToOrigin(" https_example.com_0.indexeddb.leveldb"), null);
  assert.equal(chromeOriginDirToOrigin("https_example.com_0.indexeddb.leveldb "), null);
  assert.equal(chromeOriginDirToOrigin("\thttps_example.com_0.indexeddb.leveldb"), null);
  assert.equal(chromeOriginDirToOrigin("https_example.com:8080_0.indexeddb.leveldb"), null);
});

test("parseChromeIndexedDB parses metadata, all IDB key types, raw + Snappy Blink/V8 values, and skips corrupt records", () => {
  const dateMs = Date.UTC(2026, 2, 10, 8, 30, 0);
  const binKey = Uint8Array.from([0xde, 0xad, 0xbe, 0xef]);

  // 1) Origin using Chromium standard KeyPrefix [0x00, dbId, osId, idxId].
  const appRecords = [
    // GlobalMetadata DatabaseNameKey (201): maps dbId=1 -> "AppCacheDB"
    {
      key: concatBytes(
        Uint8Array.from([0x00, 0x00, 0x00, 0x00, 201]),
        encodeIdbStringWithLength("https_app.example.com_0"),
        encodeIdbStringWithLength("AppCacheDB"),
      ),
      value: Uint8Array.from([0x01]),
      seq: 1n,
      type: 1,
    },
    // DatabaseMetaData: name (1) & version (4)
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 1]), value: encodeUtf16BE("AppCacheDB"), seq: 2n, type: 1 },
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 4]), value: Uint8Array.from([0x03]), seq: 3n, type: 1 },
    // ObjectStoreMetaData (dbId=1, osId=1): name, keyPath string, autoIncrement=true, hasKeyPath=true
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 50, 1, 0]), value: encodeUtf16BE("sessions"), seq: 4n, type: 1 },
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 50, 1, 1]), value: encodeIdbKeyPathString("id"), seq: 5n, type: 1 },
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 50, 1, 2]), value: Uint8Array.from([1]), seq: 6n, type: 1 },
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 50, 1, 6]), value: Uint8Array.from([1]), seq: 7n, type: 1 },
    // ObjectStoreData: String key + raw Blink/V8 value with record version varint (1)
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01]), encodeIdbKeyString("user-1")),
      value: concatBytes(Uint8Array.from([0x01]), wrapBlinkV8({ id: "user-1", role: "admin" })),
      seq: 8n,
      type: 1,
    },
    // ObjectStoreData: Number key + Snappy-wrapped value with 0xFF 0x11 marker
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01]), encodeIdbKeyNumber(42)),
      value: concatBytes(Uint8Array.from([0x01, 0xff, 0x11]), snappyCompress(wrapBlinkV8({ count: 42, tags: ["a", "b"] }))),
      seq: 9n,
      type: 1,
    },
    // ObjectStoreData: Date key + Snappy-wrapped value with 0xFF 0x12 0x02 marker
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01]), encodeIdbKeyDate(dateMs)),
      value: concatBytes(Uint8Array.from([0x01, 0xff, 0x12, 0x02]), snappyCompress(wrapBlinkV8("logged-in"))),
      seq: 10n,
      type: 1,
    },
    // ObjectStoreData: Binary key
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01]), encodeIdbKeyBinary(binKey)),
      value: wrapBlinkV8(new Set(["k1", "k2"])),
      seq: 11n,
      type: 1,
    },
    // ObjectStoreData: Composite Array key
    {
      key: concatBytes(
        Uint8Array.from([0x00, 0x01, 0x01, 0x01]),
        encodeIdbKeyArray([encodeIdbKeyString("ns"), encodeIdbKeyNumber(7)]),
      ),
      value: concatBytes(Uint8Array.from([0x01]), wrapBlinkV8(new Map([["ok", true]]))),
      seq: 12n,
      type: 1,
    },
    // ObjectStoreData: Corrupt / unsupported Blink tag -> must skip gracefully
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01]), encodeIdbKeyString("corrupt")),
      value: Uint8Array.from([0x01, 0xff, 20, 0xff, 15, 0x5c, 0xde, 0xad]),
      seq: 13n,
      type: 1,
    },
  ];

  // 2) Origin using explicit [0, 0, 0, dbId, ...] prefix layout + array keyPath.
  const altPrefixRecords = [
    { key: Uint8Array.from([0, 0, 0, 1, 1]), value: encodeUtf16BE("AltDB"), seq: 1n, type: 1 },
    { key: Uint8Array.from([0, 0, 0, 1, 4]), value: Uint8Array.from([2]), seq: 2n, type: 1 },
    { key: Uint8Array.from([0, 0, 0, 1, 50, 2, 0]), value: encodeUtf16BE("events"), seq: 3n, type: 1 },
    { key: Uint8Array.from([0, 0, 0, 1, 50, 2, 1]), value: encodeIdbKeyPathArray(["org", "ts"]), seq: 4n, type: 1 },
    { key: Uint8Array.from([0, 0, 0, 1, 50, 2, 2]), value: Uint8Array.from([0]), seq: 5n, type: 1 },
    {
      key: concatBytes(Uint8Array.from([0, 0, 0, 1, 2, 1]), encodeIdbKeyNumber(1)),
      value: concatBytes(Uint8Array.from([0xff, 0x12]), snappyCompress(wrapBlinkV8({ org: "acme", ts: 1 }))),
      seq: 6n,
      type: 1,
    },
  ];

  // 3) Tracker origin that should be skipped by skipTrackers.
  const trackerRecords = [
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 1]), value: encodeUtf16BE("AdDB"), seq: 1n, type: 1 },
  ];

  const parsed = parseChromeIndexedDB(
    [
      {
        origin: "https_app.example.com_0.indexeddb.leveldb",
        files: [{ name: "000001.ldb", bytes: buildLevelDbSstable(appRecords) }],
      },
      {
        origin: "https://alt.example.org",
        files: [{ name: "000001.ldb", bytes: buildLevelDbSstable(altPrefixRecords) }],
      },
      {
        origin: "https_tags.criteo.com_0.indexeddb.leveldb",
        files: [{ name: "000001.ldb", bytes: buildLevelDbSstable(trackerRecords) }],
      },
    ],
    { skipTrackers: true },
  );

  assert.equal(parsed.stats.origins, 2);
  assert.equal(parsed.stats.databases, 2);
  assert.equal(parsed.stats.records, 6);
  assert.equal(parsed.stats.skipped_records, 1);
  assert.equal(parsed.stats.skipped_domains, 1);

  const appDb = parsed.indexedDB["https://app.example.com"][0];
  assert.equal(appDb.name, "AppCacheDB");
  assert.equal(appDb.version, 3);
  assert.equal(appDb.stores.length, 1);
  const store = appDb.stores[0];
  assert.equal(store.name, "sessions");
  assert.equal(store.keyPath, "id");
  assert.equal(store.autoIncrement, true);
  assert.equal(store.records.length, 5);

  const byKeyType = {
    str: store.records.find((r) => r.key === "user-1"),
    num: store.records.find((r) => r.key === 42),
    date: store.records.find((r) => r.key instanceof Date),
    bin: store.records.find((r) => r.key instanceof Uint8Array),
    arr: store.records.find((r) => Array.isArray(r.key)),
  };
  assert.deepStrictEqual(byKeyType.str.value, { id: "user-1", role: "admin" });
  assert.deepStrictEqual(byKeyType.num.value, { count: 42, tags: ["a", "b"] });
  assert.equal(byKeyType.date.key.getTime(), dateMs);
  assert.equal(byKeyType.date.value, "logged-in");
  assert.deepStrictEqual(Array.from(byKeyType.bin.key), [0xde, 0xad, 0xbe, 0xef]);
  assert.deepStrictEqual(Array.from(byKeyType.bin.value.values()), ["k1", "k2"]);
  assert.deepStrictEqual(byKeyType.arr.key, ["ns", 7]);
  assert.equal(byKeyType.arr.value.get("ok"), true);

  const altDb = parsed.indexedDB["https://alt.example.org"][0];
  assert.equal(altDb.name, "AltDB");
  assert.equal(altDb.version, 2);
  assert.deepStrictEqual(altDb.stores[0].keyPath, ["org", "ts"]);
  assert.deepStrictEqual(altDb.stores[0].records[0], { key: 1, value: { org: "acme", ts: 1 } });
});

test("decodeIdbRecordValue fails closed on versioned envelopes and parseChromeIndexedDB decodes UTF-16BE metadata unconditionally", () => {
  // Record version 0x54 (84) followed by Blink/V8 envelope (0xff, 20, 0xff, 15) containing unsupported 0x5c tag.
  // MUST fail closed and NEVER fall back to interpreting 0x54 as V8 boolean true.
  const poisonPayload = Uint8Array.from([0x54, 0xff, 20, 0xff, 15, 0x5c, 0x01]);
  const directRes = decodeIdbRecordValue(poisonPayload);
  assert.equal(directRes.ok, false);

  // UTF-16BE bytes [0x4e, 0x2d] represent '\u4e2d' ('中'), NOT ASCII UTF-8 'N-'.
  const idbRecords = [
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 1]), value: Uint8Array.from([0x4e, 0x2d]), seq: 1n, type: 1 },
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 4]), value: Uint8Array.from([1]), seq: 2n, type: 1 },
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 50, 1, 0]), value: Uint8Array.from([0x4e, 0x2d]), seq: 3n, type: 1 },
    // Odd-length metadata string for store 2 must be rejected cleanly (not decoded as UTF-8).
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 50, 2, 0]), value: Uint8Array.from([0x4e, 0x2d, 0x00]), seq: 4n, type: 1 },
    // Poison versioned record value inside IDB must be skipped (never decoded as true).
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01]), encodeIdbKeyString("poison")),
      value: poisonPayload,
      seq: 5n,
      type: 1,
    },
    // Valid record with version 0x54 followed by valid Blink/V8 envelope still decodes cleanly.
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01]), encodeIdbKeyString("valid-v84")),
      value: concatBytes(Uint8Array.from([0x54]), wrapBlinkV8({ ok: "yes" })),
      seq: 6n,
      type: 1,
    },
  ];

  const parsed = parseChromeIndexedDB([
    {
      origin: "https_cjk.example.com_0.indexeddb.leveldb",
      files: [{ name: "000001.ldb", bytes: buildLevelDbSstable(idbRecords) }],
    },
  ]);

  assert.equal(parsed.stats.origins, 1);
  assert.equal(parsed.stats.databases, 1);
  assert.equal(parsed.stats.records, 1);
  assert.equal(parsed.stats.skipped_records, 1);

  const db = parsed.indexedDB["https://cjk.example.com"][0];
  assert.equal(db.name, "\u4e2d");
  assert.equal(db.stores[0].name, "\u4e2d");
  assert.equal(db.stores[1].name, "");
  assert.deepStrictEqual(db.stores[0].records, [{ key: "valid-v84", value: { ok: "yes" } }]);
});

test("IndexedDB fails closed on malformed Snappy envelopes, spoofed origins, trailing key bytes, and preserves UTF-16BE BOM", () => {
  // 1) Malformed compressed IDB envelopes MUST fail terminally and never fall through to raw Blink.
  assert.equal(decodeIdbRecordValue([84, 255, 17, 84]).ok, false);
  assert.equal(decodeIdbRecordValue([255, 17, 84]).ok, false);
  assert.equal(decodeIdbRecordValue([84, 255, 18, 84]).ok, false);
  assert.equal(decodeIdbRecordValue([255, 18, 2, 84]).ok, false);
  assert.equal(decodeIdbRecordValue([255, 17]).ok, false);

  // 2) Origin validation bypass in parseChromeIndexedDB: spoofed origins MUST be rejected completely.
  const validDbSst = buildLevelDbSstable([
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 1]), value: encodeUtf16BE("SpoofDB"), seq: 1n, type: 1 },
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 4]), value: Uint8Array.from([1]), seq: 2n, type: 1 },
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 50, 1, 0]), value: encodeUtf16BE("items"), seq: 3n, type: 1 },
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01]), encodeIdbKeyString("k")),
      value: concatBytes(Uint8Array.from([0x01]), wrapBlinkV8("v")),
      seq: 4n,
      type: 1,
    },
  ]);

  const spoofedParsed = parseChromeIndexedDB([
    { origin: "https://example.com@other.test/path", files: [{ name: "000001.ldb", bytes: validDbSst }] },
    { origin: "https://example.com/path", files: [{ name: "000001.ldb", bytes: validDbSst }] },
    { origin: " https://example.com", files: [{ name: "000001.ldb", bytes: validDbSst }] },
    { origin: " https_example.com_0.indexeddb.leveldb", files: [{ name: "000001.ldb", bytes: validDbSst }] },
  ]);
  assert.deepStrictEqual(spoofedParsed.indexedDB, {});
  assert.equal(spoofedParsed.stats.origins, 0);
  assert.equal(spoofedParsed.stats.databases, 0);
  assert.equal(spoofedParsed.stats.records, 0);

  // 3) UTF-16BE BOM preservation ([0xfe, 0xff, 0, 65] -> "\uFEFFA") and IDB key trailing garbage (0x63).
  const bomUtf16BE = Uint8Array.from([0xfe, 0xff, 0x00, 0x41]);
  const bomAndTrailingKeyRecords = [
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 1]), value: bomUtf16BE, seq: 1n, type: 1 },
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 4]), value: Uint8Array.from([1]), seq: 2n, type: 1 },
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 50, 1, 0]), value: bomUtf16BE, seq: 3n, type: 1 },
    // Valid string key with leading U+FEFF: type 0x01, charLen 2, bytes [0xfe, 0xff, 0x00, 0x41]
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01, 0x01, 0x02]), bomUtf16BE),
      value: concatBytes(Uint8Array.from([0x01]), wrapBlinkV8("bom-ok")),
      seq: 4n,
      type: 1,
    },
    // Malformed key with trailing 0x63 byte MUST be rejected and counted in skipped_records.
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01]), encodeIdbKeyString("trailing-key"), Uint8Array.from([0x63])),
      value: concatBytes(Uint8Array.from([0x01]), wrapBlinkV8("must-skip")),
      seq: 5n,
      type: 1,
    },
  ];

  const bomParsed = parseChromeIndexedDB([
    {
      origin: "https_bom.example.com_0.indexeddb.leveldb",
      files: [{ name: "000001.ldb", bytes: buildLevelDbSstable(bomAndTrailingKeyRecords) }],
    },
  ]);
  assert.equal(bomParsed.stats.origins, 1);
  assert.equal(bomParsed.stats.databases, 1);
  assert.equal(bomParsed.stats.records, 1);
  assert.equal(bomParsed.stats.skipped_records, 1);

  const bomDb = bomParsed.indexedDB["https://bom.example.com"][0];
  assert.equal(bomDb.name, "\uFEFFA");
  assert.equal(bomDb.stores[0].name, "\uFEFFA");
  assert.deepStrictEqual(bomDb.stores[0].records, [{ key: "\uFEFFA", value: "bom-ok" }]);
});

test("IndexedDB enforces strict Snappy wrapper precedence and recursive W3C key validity", () => {
  // 1) Multibyte varint record version ([255, 1] = 255) before Snappy wrappers and direct Snappy
  // wrappers prefixed with 0xFF 0x11 / 0xFF 0x12 MUST fail closed (no Blink fallback).
  assert.equal(decodeIdbRecordValue([255, 1, 255, 17, 84]).ok, false);
  assert.equal(decodeIdbRecordValue([255, 1, 255, 18, 84]).ok, false);
  assert.equal(decodeIdbRecordValue([255, 17, 255, 15, 84]).ok, false);
  assert.equal(decodeIdbRecordValue([255, 18, 255, 15, 84]).ok, false);

  // Valid uncompressed Blink payloads (unversioned + multibyte versioned) and valid Snappy payloads
  // (unversioned + multibyte versioned, with and without 0x02 sub-tag) still decode cleanly.
  const unversionedBlink = decodeIdbRecordValue(wrapBlinkV8({ mode: "unversioned-blink" }));
  assert.equal(unversionedBlink.ok, true);
  assert.deepStrictEqual(unversionedBlink.value, { mode: "unversioned-blink" });

  const versioned255Blink = decodeIdbRecordValue(
    concatBytes(Uint8Array.from([255, 1]), wrapBlinkV8({ mode: "v255-blink" })),
  );
  assert.equal(versioned255Blink.ok, true);
  assert.deepStrictEqual(versioned255Blink.value, { mode: "v255-blink" });

  const unversionedSnappy11 = decodeIdbRecordValue(
    concatBytes(Uint8Array.from([0xff, 0x11]), snappyCompress(wrapBlinkV8({ s: 11 }))),
  );
  assert.equal(unversionedSnappy11.ok, true);
  assert.deepStrictEqual(unversionedSnappy11.value, { s: 11 });

  const unversionedSnappy12 = decodeIdbRecordValue(
    concatBytes(Uint8Array.from([0xff, 0x12]), snappyCompress(wrapBlinkV8({ s: 12 }))),
  );
  assert.equal(unversionedSnappy12.ok, true);
  assert.deepStrictEqual(unversionedSnappy12.value, { s: 12 });

  const versioned255Snappy11 = decodeIdbRecordValue(
    concatBytes(Uint8Array.from([255, 1, 0xff, 0x11]), snappyCompress(wrapBlinkV8({ v255: 11 }))),
  );
  assert.equal(versioned255Snappy11.ok, true);
  assert.deepStrictEqual(versioned255Snappy11.value, { v255: 11 });

  const versioned255Snappy12Sub = decodeIdbRecordValue(
    concatBytes(Uint8Array.from([255, 1, 0xff, 0x12, 0x02]), snappyCompress(wrapBlinkV8({ v255: 12 }))),
  );
  assert.equal(versioned255Snappy12Sub.ok, true);
  assert.deepStrictEqual(versioned255Snappy12Sub.value, { v255: 12 });

  // 2) Recursive W3C IndexedDB key validity: null, NaN, invalid Date, and arrays containing them
  // MUST be rejected and counted in stats.skipped_records with 0 imported records.
  const invalidKeyRecords = [
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 1]), value: encodeUtf16BE("KeyGuardDB"), seq: 1n, type: 1 },
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 4]), value: Uint8Array.from([1]), seq: 2n, type: 1 },
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 50, 1, 0]), value: encodeUtf16BE("items"), seq: 3n, type: 1 },
    // Null key (0x00)
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01]), Uint8Array.from([0x00])),
      value: concatBytes(Uint8Array.from([0x01]), wrapBlinkV8("null-key")),
      seq: 4n,
      type: 1,
    },
    // NaN number key
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01]), encodeIdbKeyNumber(NaN)),
      value: concatBytes(Uint8Array.from([0x01]), wrapBlinkV8("nan-key")),
      seq: 5n,
      type: 1,
    },
    // Invalid Date key (Date(NaN))
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01]), encodeIdbKeyDate(NaN)),
      value: concatBytes(Uint8Array.from([0x01]), wrapBlinkV8("invalid-date-key")),
      seq: 6n,
      type: 1,
    },
    // Array key containing null: [null]
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01]), encodeIdbKeyArray([Uint8Array.from([0x00])])),
      value: concatBytes(Uint8Array.from([0x01]), wrapBlinkV8("array-null-key")),
      seq: 7n,
      type: 1,
    },
    // Array key containing NaN: [NaN]
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01]), encodeIdbKeyArray([encodeIdbKeyNumber(NaN)])),
      value: concatBytes(Uint8Array.from([0x01]), wrapBlinkV8("array-nan-key")),
      seq: 8n,
      type: 1,
    },
    // Nested array key containing invalid Date: [[new Date(NaN)]]
    {
      key: concatBytes(
        Uint8Array.from([0x00, 0x01, 0x01, 0x01]),
        encodeIdbKeyArray([encodeIdbKeyArray([encodeIdbKeyDate(NaN)])]),
      ),
      value: concatBytes(Uint8Array.from([0x01]), wrapBlinkV8("nested-invalid-date-key")),
      seq: 9n,
      type: 1,
    },
  ];

  const parsed = parseChromeIndexedDB([
    {
      origin: "https_invalid-keys.example_0.indexeddb.leveldb",
      files: [{ name: "000001.ldb", bytes: buildLevelDbSstable(invalidKeyRecords) }],
    },
  ]);

  assert.equal(parsed.stats.origins, 1);
  assert.equal(parsed.stats.databases, 1);
  assert.equal(parsed.stats.records, 0);
  assert.equal(parsed.stats.skipped_records, 6);
  assert.deepStrictEqual(parsed.indexedDB["https://invalid-keys.example"][0].stores[0].records, []);
});

test("IndexedDB rejects nested compressed envelopes, decodes little-endian KeyPrefix store IDs, preserves unpaired UTF-16 surrogates, and counts missing-key ObjectStoreData skips", () => {
  // 1) Nested compression wrappers after Snappy decompression MUST be rejected.
  const nested17 = decodeIdbRecordValue([255, 17, 5, 16, 255, 17, 255, 15, 84]);
  assert.equal(nested17.ok, false);
  assert.equal(nested17.reason, "nested_compressed_envelope");

  const nested18 = decodeIdbRecordValue([255, 18, 5, 16, 255, 18, 255, 15, 84]);
  assert.equal(nested18.ok, false);
  assert.equal(nested18.reason, "nested_compressed_envelope");

  const nestedCross = decodeIdbRecordValue([255, 17, 5, 16, 255, 18, 255, 15, 84]);
  assert.equal(nestedCross.ok, false);
  assert.equal(nestedCross.reason, "nested_compressed_envelope");

  const nestedSubTag = decodeIdbRecordValue([255, 18, 2, 5, 16, 255, 18, 255, 15, 84]);
  assert.equal(nestedSubTag.ok, false);
  assert.equal(nestedSubTag.reason, "nested_compressed_envelope");

  const nestedVersioned = decodeIdbRecordValue([1, 255, 17, 5, 16, 255, 17, 255, 15, 84]);
  assert.equal(nestedVersioned.ok, false);
  assert.equal(nestedVersioned.reason, "nested_compressed_envelope");

  // 2) Chromium KeyPrefix::Decode uses LITTLE-ENDIAN integers for dbId, osId, idxId.
  // Prefix [4, 1, 0, 1, 1] -> dbBytes=1 (1), osBytes=2 ([0x00, 0x01] LE = 256), idxBytes=1 (1).
  const leStoreRecords = [
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 1]), value: encodeUtf16BE("LittleEndianDB"), seq: 1n, type: 1 },
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 4]), value: Uint8Array.from([1]), seq: 2n, type: 1 },
    // ObjectStoreMetaData for store 1 and store 256 (varint 256 = [0x80, 0x02]).
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 50, 1, 0]), value: encodeUtf16BE("store-1"), seq: 3n, type: 1 },
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x00, 0x00, 50]), encodeVarint32(256), Uint8Array.from([0])),
      value: encodeUtf16BE("store-256"),
      seq: 4n,
      type: 1,
    },
    // Record with 2-byte little-endian osId=256 ([4, 1, 0, 1, 1]) must land in store 256, leaving store 1 empty.
    {
      key: concatBytes(Uint8Array.from([4, 1, 0, 1, 1]), encodeIdbKeyString("k-256")),
      value: concatBytes(Uint8Array.from([0x01]), wrapBlinkV8({ store: 256 })),
      seq: 5n,
      type: 1,
    },
  ];
  const leParsed = parseChromeIndexedDB([
    {
      origin: "https_le-prefix.example_0.indexeddb.leveldb",
      files: [{ name: "000001.ldb", bytes: buildLevelDbSstable(leStoreRecords) }],
    },
  ]);
  assert.equal(leParsed.stats.records, 1);
  assert.equal(leParsed.stats.skipped_records, 0);
  const leDb = leParsed.indexedDB["https://le-prefix.example"][0];
  assert.equal(leDb.stores.length, 2);
  assert.equal(leDb.stores[0].name, "store-1");
  assert.deepStrictEqual(leDb.stores[0].records, []);
  assert.equal(leDb.stores[1].name, "store-256");
  assert.deepStrictEqual(leDb.stores[1].records, [{ key: "k-256", value: { store: 256 } }]);

  // 3) Lossless UTF-16 code-unit decoding preserves unpaired surrogates (\ud800) without U+FFFD replacement.
  // 3a) V8 TwoByteString in Blink v20 envelope via v8.serialize({ '\ud800': 1, '\ufffd': 2 }).
  const surrogateObjPayload = concatBytes(
    Uint8Array.from([0xff, 20]),
    v8.serialize({ "\ud800": 1, "\ufffd": 2 }),
  );
  const decodedSurrogateObj = decodeBlinkSerializedValue(surrogateObjPayload);
  assert.equal(decodedSurrogateObj.ok, true);
  assert.equal(Object.keys(decodedSurrogateObj.value).length, 2);
  assert.equal(decodedSurrogateObj.value["\ud800"], 1);
  assert.equal(decodedSurrogateObj.value["\ufffd"], 2);

  // 3b) Local Storage UTF-16LE keys and values with unpaired surrogates stay distinct from U+FFFD.
  const lsKeyUtf16 = (origin, k) => concatBytes(UTF8.encode(`_${origin}`), Uint8Array.from([0x00, 0x00]), encodeUtf16LE(k));
  const lsValUtf16 = (v) => concatBytes(Uint8Array.from([0x00]), encodeUtf16LE(v));
  const lsSurrogateSst = buildLevelDbSstable([
    { key: lsKeyUtf16("https://surrogate.example", "\ud800"), value: lsValUtf16("hi-\ud800"), seq: 1n, type: 1 },
    { key: lsKeyUtf16("https://surrogate.example", "\ufffd"), value: lsValUtf16("rep-\ufffd"), seq: 2n, type: 1 },
  ]);
  const lsSurrogateParsed = parseChromeLocalStorage([{ name: "000001.ldb", bytes: lsSurrogateSst }]);
  assert.equal(lsSurrogateParsed.stats.keys, 2);
  assert.equal(lsSurrogateParsed.stats.skipped_entries, 0);
  assert.equal(lsSurrogateParsed.localStorage["https://surrogate.example"]["\ud800"], "hi-\ud800");
  assert.equal(lsSurrogateParsed.localStorage["https://surrogate.example"]["\ufffd"], "rep-\ufffd");

  // 3c) IndexedDB UTF-16BE string key and metadata containing unpaired surrogate '\ud800' decode cleanly.
  const idbSurrogateRecords = [
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 1]), value: encodeUtf16BE("DB-\ud800"), seq: 1n, type: 1 },
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 4]), value: Uint8Array.from([1]), seq: 2n, type: 1 },
    { key: Uint8Array.from([0x00, 0x01, 0x00, 0x00, 50, 1, 0]), value: encodeUtf16BE("Store-\ud800"), seq: 3n, type: 1 },
    {
      key: concatBytes(Uint8Array.from([0x00, 0x01, 0x01, 0x01]), encodeIdbKeyString("key-\ud800")),
      value: concatBytes(Uint8Array.from([0x01]), surrogateObjPayload),
      seq: 4n,
      type: 1,
    },
  ];
  const idbSurrogateParsed = parseChromeIndexedDB([
    {
      origin: "https_surrogate.example_0.indexeddb.leveldb",
      files: [{ name: "000001.ldb", bytes: buildLevelDbSstable(idbSurrogateRecords) }],
    },
  ]);
  assert.equal(idbSurrogateParsed.stats.records, 1);
  assert.equal(idbSurrogateParsed.stats.skipped_records, 0);
  const surDb = idbSurrogateParsed.indexedDB["https://surrogate.example"][0];
  assert.equal(surDb.name, "DB-\ud800");
  assert.equal(surDb.stores[0].name, "Store-\ud800");
  assert.equal(surDb.stores[0].records[0].key, "key-\ud800");
  assert.equal(surDb.stores[0].records[0].value["\ud800"], 1);
  assert.equal(surDb.stores[0].records[0].value["\ufffd"], 2);

  // 4) 4-byte ObjectStoreData prefix [0, 1, 1, 1] with missing key payload must be counted in
  // skipped_records WITHOUT creating a phantom unnamed database or store.
  const missingKeyWal = buildLevelDbWal([
    {
      baseSeq: 1n,
      ops: [
        {
          type: 1,
          key: Uint8Array.from([0, 1, 1, 1]),
          value: concatBytes(Uint8Array.from([0x01]), wrapBlinkV8("missing-key")),
        },
      ],
    },
  ]);
  const missingKeyParsed = parseChromeIndexedDB([
    {
      origin: "https_missing-key.example_0.indexeddb.leveldb",
      files: [{ name: "000001.log", bytes: missingKeyWal }],
    },
  ]);
  assert.deepStrictEqual(missingKeyParsed.indexedDB, {});
  assert.equal(missingKeyParsed.stats.origins, 0);
  assert.equal(missingKeyParsed.stats.databases, 0);
  assert.equal(missingKeyParsed.stats.records, 0);
  assert.equal(missingKeyParsed.stats.skipped_records, 1);

  // Invalid record value (standalone V8 Hole) without DB/store metadata must also defer creation.
  const invalidValWal = buildLevelDbWal([
    {
      baseSeq: 1n,
      ops: [
        {
          type: 1,
          key: concatBytes(Uint8Array.from([0, 1, 1, 1]), encodeIdbKeyString("bad-val")),
          value: Uint8Array.from([1, 255, 20, 255, 15, 45]),
        },
      ],
    },
  ]);
  const invalidValParsed = parseChromeIndexedDB([
    {
      origin: "https_invalid-val.example_0.indexeddb.leveldb",
      files: [{ name: "000001.log", bytes: invalidValWal }],
    },
  ]);
  assert.deepStrictEqual(invalidValParsed.indexedDB, {});
  assert.equal(invalidValParsed.stats.origins, 0);
  assert.equal(invalidValParsed.stats.databases, 0);
  assert.equal(invalidValParsed.stats.records, 0);
  assert.equal(invalidValParsed.stats.skipped_records, 1);
});

// ---------------------------------------------------------------------------
// 8. Chrome Bookmarks JSON Parser
// ---------------------------------------------------------------------------

test("parseChromeBookmarksJson recurses all roots, keeps http(s) only, and applies domain filters", () => {
  const sampleBookmarks = JSON.stringify({
    version: 1,
    roots: {
      bookmark_bar: {
        type: "folder",
        name: "Bookmarks bar",
        children: [
          { type: "url", name: "Dashboard", url: "https://app.example.com/dash" },
          {
            type: "folder",
            name: "Engineering",
            children: [
              {
                type: "folder",
                name: "Docs",
                children: [
                  { type: "url", name: "API Reference", url: "http://docs.example.com/api" },
                  { type: "url", name: "Bookmarklet", url: "javascript:alert(1)" },
                ],
              },
            ],
          },
        ],
      },
      other: {
        type: "folder",
        name: "Other bookmarks",
        children: [
          { type: "url", name: "Ad Console", url: "https://ads.doubleclick.net/panel" },
          { type: "url", name: "Chrome Settings", url: "chrome://settings" },
          { type: "url", name: "Broken", url: "not a valid url" },
        ],
      },
      synced: {
        type: "folder",
        name: "Mobile bookmarks",
        children: [
          { type: "url", name: "GitHub", url: "https://github.com/org/repo" },
        ],
      },
    },
  });

  const parsed = parseChromeBookmarksJson(sampleBookmarks, { skipTrackers: true });
  assert.deepStrictEqual(parsed.bookmarks, [
    {
      title: "Dashboard",
      url: "https://app.example.com/dash",
      folderPath: ["Bookmarks bar"],
    },
    {
      title: "API Reference",
      url: "http://docs.example.com/api",
      folderPath: ["Bookmarks bar", "Engineering", "Docs"],
    },
    {
      title: "GitHub",
      url: "https://github.com/org/repo",
      folderPath: ["Mobile bookmarks"],
    },
  ]);
  assert.deepStrictEqual(parsed.stats, {
    total: 3,
    skipped_domains: 1,
    skipped_invalid: 3,
  });

  // Malformed JSON handled safely without throwing.
  const bad = parseChromeBookmarksJson("{invalid json");
  assert.deepStrictEqual(bad, {
    bookmarks: [],
    stats: { total: 0, skipped_domains: 0, skipped_invalid: 1 },
  });
});
