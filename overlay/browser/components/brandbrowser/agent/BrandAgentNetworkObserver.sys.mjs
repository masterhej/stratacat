import {
  agentError,
  arrayInputStreamForBytes,
  channelCorrelationKey,
  isSuccessNsResult,
  numberOrZero,
} from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";
import { BrandAgentRegistry } from "resource:///modules/brandbrowser/agent/BrandAgentRegistry.sys.mjs";
import { BrandAgentPolicyEnforcer } from "resource:///modules/brandbrowser/agent/BrandAgentPolicyEnforcer.sys.mjs";
import {
  MAX_TAB_CAPTURE_BYTES,
  classifyResourceType,
  formatBlockAttribution,
  httpAuthTarget,
  isNonFatalNavigationError,
  nsResultName,
  parseWwwAuthenticate,
} from "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs";

const TYPE_DOCUMENT = 6;
const TYPE_SUBDOCUMENT = 7;
const MAX_CAPTURE_RULES_PER_TAB = 32;
const OBSERVER_TOPICS = Object.freeze([
  "http-on-modify-request",
  "http-on-examine-response",
  "http-on-examine-cached-response",
  "http-on-stop-request",
]);

function collectChannelHeaders(channel, kind = "request") {
  const list = [];
  const fn = kind === "response" ? "visitResponseHeaders" : "visitRequestHeaders";
  if (typeof channel?.[fn] !== "function") {
    return list;
  }
  try {
    channel[fn]({
      visitHeader(name, value) {
        list.push([name, value]);
      },
    });
  } catch {
    try {
      channel[fn]((name, value) => list.push([name, value]));
    } catch {}
  }
  return list;
}

function bytesFromByteArray(data) {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (Array.isArray(data)) {
    return Uint8Array.from(data);
  }
  return new Uint8Array(data ?? []);
}

function concatChunks(chunks, total) {
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function readInputBytes(inputStream, count) {
  if (typeof Cc !== "undefined" && Cc?.["@mozilla.org/binaryinputstream;1"] && Ci?.nsIBinaryInputStream) {
    const binary = Cc["@mozilla.org/binaryinputstream;1"].createInstance(Ci.nsIBinaryInputStream);
    binary.setInputStream(inputStream);
    return bytesFromByteArray(binary.readByteArray(count));
  }
  if (typeof inputStream?.readByteArray === "function") {
    return bytesFromByteArray(inputStream.readByteArray(count));
  }
  throw agentError("internal_error", "Unable to read a response stream");
}

function encodingConverterNames(encoding) {
  const names = [];
  for (const rawPart of String(encoding ?? "").split(",")) {
    const normalized = rawPart.trim().toLowerCase();
    if (!normalized || normalized === "identity") {
      continue;
    }
    if (normalized === "gzip" || normalized === "x-gzip") {
      names.push("gzip");
    } else if (normalized === "deflate") {
      names.push("deflate");
    } else if (normalized === "br" || normalized === "brotli") {
      names.push("br");
    } else if (normalized === "zstd") {
      names.push("zstd");
    } else {
      names.push(normalized);
    }
  }
  return names;
}

function encodingConverterName(encoding) {
  return encodingConverterNames(encoding)[0] ?? "";
}

export class BrandAgentNetworkObserver {
  constructor({
    registry = null,
    policyEnforcer = null,
    notifyStatus = null,
  } = {}) {
    this.registry = registry ?? new BrandAgentRegistry();
    this.policyEnforcer = policyEnforcer ?? new BrandAgentPolicyEnforcer({ registry: this.registry });
    this._notifyStatus = typeof notifyStatus === "function" ? notifyStatus : () => {};
    this._captureMetaByRecord = new WeakMap();
    this._docChannelTracker = new Map();
    this._registeredWith = null;
    if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.generateQI === "function") {
      this.QueryInterface = ChromeUtils.generateQI(["nsIObserver"]);
    } else {
      this.QueryInterface = () => this;
    }
  }

  registerObservers(obsService = null) {
    const obs = obsService ?? (typeof Services !== "undefined" ? Services?.obs : null);
    if (!obs || this._registeredWith === obs) {
      return;
    }
    for (const topic of OBSERVER_TOPICS) {
      obs.addObserver?.(this, topic);
    }
    this._registeredWith = obs;
  }

  unregisterObservers() {
    const obs = this._registeredWith;
    if (!obs) {
      return;
    }
    for (const topic of OBSERVER_TOPICS) {
      try {
        obs.removeObserver?.(this, topic);
      } catch {}
    }
    this._registeredWith = null;
  }

  observe(subject, topic) {
    if (topic === "http-on-modify-request") {
      this.onHttpModifyRequest(subject);
    } else if (topic === "http-on-examine-response" || topic === "http-on-examine-cached-response") {
      this.onHttpExamineResponse(subject);
    } else if (topic === "http-on-stop-request") {
      this.onHttpStopRequest(subject);
    }
  }

  _asInterface(subject, iface) {
    if (!subject) {
      return null;
    }
    if (!iface) {
      return subject;
    }
    try {
      return typeof subject.QueryInterface === "function" ? subject.QueryInterface(iface) : subject;
    } catch {
      return null;
    }
  }

  findTabForChannel(channel) {
    const info = channel?.loadInfo;
    const browsingContext = info?.targetBrowsingContext ?? info?.frameBrowsingContext ?? info?.browsingContext ??
      channel?.browsingContext ?? channel?.notificationCallbacks?.browsingContext ?? null;
    if (!browsingContext) {
      return null;
    }
    const found = this.registry.findTabByBrowsingContext(browsingContext);
    if (!found || !found.session || !this.registry.isLeaseCurrent(found.session.jobOwnerId)) {
      return null;
    }
    return { ...found, info };
  }

  _hasTrackedTabs() {
    return this.registry.sessions.size > 0 || this.registry.poolTabs.size > 0;
  }

  onHttpModifyRequest(subject) {
    const channel = this._asInterface(subject, typeof Ci !== "undefined" ? Ci?.nsIChannel : null);
    if (!channel) {
      return;
    }
    const info = channel.loadInfo;
    const policyType = numberOrZero(info?.externalContentPolicyType);
    const isDoc = policyType === TYPE_DOCUMENT;
    const isSubdoc = policyType === TYPE_SUBDOCUMENT;
    const hasTracked = this._hasTrackedTabs();
    if (!hasTracked && !isDoc && !isSubdoc) {
      return;
    }
    const allowed = typeof this.policyEnforcer?.mayLoadDocument === "function"
      ? this.policyEnforcer.mayLoadDocument(channel.URI, info)
      : true;
    const found = hasTracked ? this.findTabForChannel(channel) : null;
    if (!allowed) {
      if (found) {
        const url = channel.URI?.spec ?? "";
        const key = channelCorrelationKey(channel);
        const httpChan = this._asInterface(channel, typeof Ci !== "undefined" ? Ci?.nsIHttpChannel : null) ?? channel;
        const stage = isSubdoc ? "subframe" : "document";
        const attribution = formatBlockAttribution({ url, stage });
        found.record.network?.recordBlocked({
          key,
          url,
          reason: attribution.reason,
          stage,
          method: httpChan?.requestMethod ?? "GET",
          type: classifyResourceType(policyType),
        });
        if (isDoc) {
          found.record.activeNavigation?.noteBlocked(attribution);
        }
      }
      try {
        channel.cancel?.(typeof Cr !== "undefined" ? Cr.NS_ERROR_ABORT : 0x80004004);
      } catch {}
      return;
    }
    if (!found) {
      return;
    }
    const url = channel.URI?.spec ?? "";
    const key = channelCorrelationKey(channel);
    const httpChan = this._asInterface(channel, typeof Ci !== "undefined" ? Ci?.nsIHttpChannel : null) ?? channel;
    if (found.session?.overrides?.acceptLanguage && typeof httpChan?.setRequestHeader === "function") {
      try {
        httpChan.setRequestHeader("Accept-Language", found.session.overrides.acceptLanguage, false);
      } catch {}
    }
    if (found.session?.overrides?.userAgent && typeof httpChan?.setRequestHeader === "function") {
      try {
        httpChan.setRequestHeader("User-Agent", found.session.overrides.userAgent, false);
      } catch {}
    }
    found.record.network?.recordRequestStart({
      key,
      method: httpChan?.requestMethod ?? channel.requestMethod ?? "GET",
      url,
      type: classifyResourceType(policyType),
      requestHeaders: collectChannelHeaders(httpChan, "request"),
    });
    if (policyType === TYPE_DOCUMENT && key) {
      found.record._lastDocChannelKey = key;
      this._docChannelTracker.set(key, found.record.activeNavigation ?? null);
      if (this._docChannelTracker.size > 500) {
        const oldestKey = this._docChannelTracker.keys().next().value;
        this._docChannelTracker.delete(oldestKey);
      }
    }
  }

  _captureMeta(record) {
    let map = this._captureMetaByRecord.get(record);
    if (!map) {
      map = new Map();
      this._captureMetaByRecord.set(record, map);
    }
    return map;
  }

  _streamConverterService() {
    try {
      if (typeof Cc !== "undefined" && Cc?.["@mozilla.org/streamConverters;1"] && Ci?.nsIStreamConverterService) {
        return Cc["@mozilla.org/streamConverters;1"].getService(Ci.nsIStreamConverterService);
      }
    } catch {}
    return null;
  }

  decodeCompressedBytes(bytes, encoding, channel = null, maxOutputBytes = MAX_TAB_CAPTURE_BYTES, inputTruncated = false) {
    const converterNames = encodingConverterNames(encoding);
    if (!converterNames.length) {
      return Promise.resolve({ status: "captured", bytes, truncated: false });
    }
    const service = this._streamConverterService();
    if (!service || typeof service.asyncConvertData !== "function") {
      return Promise.resolve({ status: "compressed_unavailable", bytes: new Uint8Array(0), truncated: false });
    }
    const cap = Math.max(1, Math.min(MAX_TAB_CAPTURE_BYTES, Number(maxOutputBytes) || MAX_TAB_CAPTURE_BYTES));
    return new Promise(resolve => {
      const chunks = [];
      let total = 0;
      let decompressedTruncated = false;
      let finished = false;
      const finish = status => {
        if (finished) {
          return;
        }
        finished = true;
        if (!status) {
          resolve({ status: "decompressed", bytes: concatChunks(chunks, total), truncated: decompressedTruncated });
        } else if ((inputTruncated || decompressedTruncated) && total > 0) {
          resolve({ status: "decompressed", bytes: concatChunks(chunks, total), truncated: true });
        } else {
          resolve({ status: "decode_error", bytes: new Uint8Array(0), truncated: false });
        }
      };
      const listener = {
        QueryInterface: typeof ChromeUtils !== "undefined" && typeof ChromeUtils.generateQI === "function"
          ? ChromeUtils.generateQI(["nsIStreamListener", "nsIRequestObserver"])
          : function() { return this; },
        onStartRequest() {},
        onDataAvailable(request, inputStream, offset, count) {
          try {
            const chunk = readInputBytes(inputStream, count);
            const remaining = Math.max(0, cap - total);
            if (remaining > 0) {
              const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
              chunks.push(slice);
              total += slice.byteLength;
            }
            if (chunk.byteLength > remaining) {
              decompressedTruncated = true;
            }
          } catch {
            finish(1);
          }
        },
        onStopRequest(request, statusCode) {
          finish(Number(statusCode) && !isSuccessNsResult(statusCode) ? 1 : 0);
        },
      };
      try {
        let nextListener = listener;
        for (const name of converterNames) {
          nextListener = service.asyncConvertData(name, "uncompressed", nextListener, null);
        }
        const input = arrayInputStreamForBytes(bytes);
        nextListener.onStartRequest?.(channel ?? null);
        nextListener.onDataAvailable?.(channel ?? null, input, 0, bytes.byteLength);
        nextListener.onStopRequest?.(channel ?? null, 0);
        if (!finished && typeof nextListener.onDataAvailable !== "function" && typeof nextListener.onStopRequest !== "function") {
          finish(1);
        }
      } catch {
        finish(1);
      }
    });
  }

  installResponseBodyTee(channel, record, entryId, maxBodyBytes, mime, contentEncoding = "") {
    let traceable = null;
    try {
      if (typeof Ci === "undefined" || !Ci.nsITraceableChannel || typeof channel?.QueryInterface !== "function") {
        return false;
      }
      traceable = channel.QueryInterface(Ci.nsITraceableChannel);
    } catch {
      return false;
    }
    if (!traceable || typeof traceable.setNewListener !== "function") {
      return false;
    }
    const canTeeStream = Boolean(
      typeof Cc !== "undefined" &&
      Cc?.["@mozilla.org/storagestream;1"] &&
      Cc?.["@mozilla.org/binaryoutputstream;1"] &&
      Ci?.nsIStorageStream &&
      Ci?.nsIBinaryOutputStream,
    );
    if (!canTeeStream) {
      return false;
    }
    try {
      const chunks = [];
      let total = 0;
      let truncated = false;
      const observer = this;
      const listener = {
        originalListener: null,
        onStartRequest(request) {
          this.originalListener?.onStartRequest?.(request);
        },
        onDataAvailable(request, inputStream, offset, count) {
          let outStream = inputStream;
          let outLen = count;
          let readConsumed = false;
          try {
            const data = readInputBytes(inputStream, count);
            readConsumed = true;
            outLen = data.byteLength;
            if (outLen) {
              const remaining = Math.max(0, maxBodyBytes - total);
              if (remaining > 0) {
                const slice = data.byteLength > remaining ? data.subarray(0, remaining) : data;
                chunks.push(slice);
                total += slice.byteLength;
              }
              if (data.byteLength > remaining) {
                truncated = true;
              }
              const storage = Cc["@mozilla.org/storagestream;1"].createInstance(Ci.nsIStorageStream);
              storage.init(8192, Math.max(1, outLen), null);
              const binaryOut = Cc["@mozilla.org/binaryoutputstream;1"].createInstance(Ci.nsIBinaryOutputStream);
              binaryOut.setOutputStream(storage.getOutputStream(0));
              binaryOut.writeByteArray(Array.from(data));
              binaryOut.close();
              outStream = storage.newInputStream(0);
            }
          } catch (copyError) {
            if (readConsumed) {
              throw copyError;
            }
          }
          if (outLen > 0 || !readConsumed) {
            this.originalListener?.onDataAvailable?.(request, outStream, offset, outLen);
          }
        },
        onStopRequest(request, statusCode) {
          const encoded = concatChunks(chunks, total);
          observer.decodeCompressedBytes(encoded, contentEncoding, channel, maxBodyBytes, truncated).then(decoded => {
            const meta = observer._captureMeta(record);
            if (decoded.status === "compressed_unavailable" || decoded.status === "decode_error") {
              meta.set(String(entryId), {
                capture_status: decoded.status,
                encoding: encodingConverterName(contentEncoding) || String(contentEncoding ?? ""),
                mime,
              });
              return;
            }
            const text = new TextDecoder("utf-8", { fatal: false }).decode(decoded.bytes);
            record.network?.recordResponseBody(entryId, text, { mime, truncated: Boolean(truncated || decoded.truncated) });
            meta.set(String(entryId), {
              capture_status: encodingConverterName(contentEncoding) ? "decompressed" : "captured",
              encoding: encodingConverterName(contentEncoding) || "",
              mime,
            });
          }).catch(() => {
            observer._captureMeta(record).set(String(entryId), {
              capture_status: "decode_error",
              encoding: encodingConverterName(contentEncoding) || "",
              mime,
            });
          });
          this.originalListener?.onStopRequest?.(request, statusCode);
        },
        QueryInterface: typeof ChromeUtils !== "undefined" && typeof ChromeUtils.generateQI === "function"
          ? ChromeUtils.generateQI(["nsIStreamListener", "nsIRequestObserver"])
          : function() { return this; },
      };
      listener.originalListener = traceable.setNewListener(listener);
      return true;
    } catch {
      return false;
    }
  }

  onHttpExamineResponse(subject) {
    if (!this._hasTrackedTabs()) {
      return;
    }
    const httpChan = this._asInterface(subject, typeof Ci !== "undefined" ? Ci?.nsIHttpChannel : null);
    if (!httpChan) {
      return;
    }
    const found = this.findTabForChannel(httpChan);
    if (!found) {
      return;
    }
    const { record, info } = found;
    const key = channelCorrelationKey(httpChan);
    let status = 0;
    let mime = "";
    let bytes = 0;
    try { status = httpChan.responseStatus; } catch {}
    try { mime = httpChan.contentType ?? ""; } catch {}
    try { bytes = Math.max(0, Number(httpChan.contentLength) || 0); } catch {}
    const responseHeaders = collectChannelHeaders(httpChan, "response");
    const entry = record.network?.recordResponse({
      key,
      status,
      mime,
      responseHeaders,
      bytes,
    });
    const isDoc = numberOrZero(info?.externalContentPolicyType) === TYPE_DOCUMENT;
    const hasTrackedNav = this._docChannelTracker.has(key);
    const trackedNav = hasTrackedNav ? this._docChannelTracker.get(key) : undefined;
    if (isDoc && status > 0 && (!hasTrackedNav || trackedNav === record.activeNavigation)) {
      record.activeNavigation?.noteResponseStatus(status);
    }
    if (isDoc && status === 401) {
      let wwwAuth = "";
      try {
        wwwAuth = httpChan.getResponseHeader?.("WWW-Authenticate") ?? "";
      } catch {
        const header = responseHeaders.find(([name]) => /^www-authenticate$/iu.test(name));
        wwwAuth = header ? header[1] : "";
      }
      const parsed = parseWwwAuthenticate(wwwAuth);
      const urlStr = httpChan.URI?.spec ?? "";
      // Necko keys the auth cache by the network partition of this channel.
      const outReg = {};
      const outPart = {};
      try {
        Services.scriptSecurityManager.getChannelResultPrincipals(httpChan, outReg, outPart);
      } catch {}
      const partitionedPrincipal = outPart.value ?? null;
      try {
        record.pendingAuthChallenge = {
          ...httpAuthTarget(urlStr, httpChan.URI?.port, httpChan.URI?.asciiHost),
          channelKey: key,
          partitionedPrincipal,
          originAttributes: partitionedPrincipal?.originAttributes ?? info?.originAttributes,
          isPrivate: Boolean(info?.originAttributes?.privateBrowsingId),
          authType: parsed.authType,
          realm: parsed.realm,
          proxy: false,
          createdAt: Date.now(),
        };
      } catch {}
    }
    if (!entry) {
      return;
    }
    const rule = record.network?.shouldCapture(entry.url);
    if (!rule) {
      return;
    }
    let contentEncoding = (responseHeaders.find(([name]) => /^content-encoding$/iu.test(name))?.[1] ?? "")
      .trim().toLowerCase();
    try {
      if (typeof Ci !== "undefined" && Ci?.nsIEncodedChannel &&
          httpChan instanceof Ci.nsIEncodedChannel && httpChan.hasContentDecompressed) {
        contentEncoding = "";
      }
    } catch {}
    const converterNeeded = Boolean(encodingConverterName(contentEncoding));
    if (converterNeeded && !this._streamConverterService()) {
      this._captureMeta(record).set(String(entry.id), {
        capture_status: "compressed_unavailable",
        encoding: encodingConverterName(contentEncoding),
        mime,
      });
      return;
    }
    this.installResponseBodyTee(httpChan, record, entry.id, rule.maxBodyBytes, mime, contentEncoding);
  }

  onHttpStopRequest(subject) {
    if (!this._hasTrackedTabs()) {
      return;
    }
    const channel = this._asInterface(subject, typeof Ci !== "undefined" ? Ci?.nsIChannel : null);
    if (!channel) {
      return;
    }
    const found = this.findTabForChannel(channel);
    if (!found) {
      return;
    }
    const { record, info } = found;
    const httpChan = this._asInterface(channel, typeof Ci !== "undefined" ? Ci?.nsIHttpChannel : null) ?? channel;
    const key = channelCorrelationKey(channel);
    let status = null;
    let bytes = null;
    try { status = httpChan.responseStatus; } catch {}
    try {
      const size = Number(httpChan.decodedBodySize ?? httpChan.transferSize ?? httpChan.contentLength ?? channel.contentLength);
      if (Number.isFinite(size) && size >= 0) {
        bytes = size;
      }
    } catch {}
    const nsStatus = channel.status ?? 0;
    const netError = !isSuccessNsResult(nsStatus) ? nsResultName(nsStatus) : null;
    const hasTrackedNav = this._docChannelTracker.has(key);
    const trackedNav = hasTrackedNav ? this._docChannelTracker.get(key) : undefined;
    if (hasTrackedNav) {
      this._docChannelTracker.delete(key);
    }
    const isDoc = numberOrZero(info?.externalContentPolicyType) === TYPE_DOCUMENT;
    const tracker = isDoc && (!hasTrackedNav || trackedNav === record.activeNavigation)
      ? record.activeNavigation : null;
    const effectiveStatus = status || tracker?.httpStatus || 0;
    const isTransition = netError === "NS_BINDING_REDIRECTED" ||
      ((netError === "NS_ERROR_NET_EMPTY_RESPONSE" || netError === "NS_ERROR_NET_ERROR_RESPONSE") &&
        effectiveStatus >= 400);
    record.network?.recordFinished({ key, status, bytes, netError: isTransition ? null : netError });
    if (!tracker) {
      return;
    }
    if (status > 0 && tracker.httpStatus == null) {
      tracker.noteResponseStatus(status);
    }
    if (netError && !tracker.blocked && !isNonFatalNavigationError(netError, effectiveStatus)) {
      tracker.noteNetError(netError);
    }
  }

  noteConsoleEvent(browsingContext, entry = {}) {
    const found = this.registry.findTabByBrowsingContext(browsingContext);
    if (!found?.session || !found.record || !this.registry.isLeaseCurrent(found.session.jobOwnerId)) {
      return null;
    }
    return found.record.console?.push?.(entry) ?? null;
  }

  networkLog({ session_id, tab_id, since_gen = 0, filter = null, include_bodies = false, max_entries = 50 } = {}) {
    const session = this.registry.requireSession(session_id);
    const record = this.registry.getTabRecord(session, tab_id);
    return record.network.query({
      sinceGen: since_gen,
      filter,
      includeBodies: Boolean(include_bodies),
      maxEntries: max_entries,
    });
  }

  networkCapture({ session_id, tab_id, url_glob = null, max_body_bytes = 65536, clear = false, enabled = true } = {}) {
    const session = this.registry.requireSession(session_id);
    const record = this.registry.getTabRecord(session, tab_id);
    if (clear || enabled === false) {
      this._captureMeta(record).clear();
      return { ok: true, rules: record.network.clearCaptureRules(), enabled: false };
    }
    if (url_glob) {
      const glob = String(url_glob).trim();
      const existingRules = typeof record.network?.listCaptureRules === "function"
        ? record.network.listCaptureRules()
        : [];
      const existing = existingRules.some(rule => rule.url_glob === glob || rule.urlGlob === glob);
      if (!existing && existingRules.length >= MAX_CAPTURE_RULES_PER_TAB) {
        throw agentError("invalid_params", `At most ${MAX_CAPTURE_RULES_PER_TAB} network capture rules are allowed per tab`, {
          limit: MAX_CAPTURE_RULES_PER_TAB,
        });
      }
      return {
        ok: true,
        enabled: true,
        rules: record.network.addCaptureRule({ urlGlob: glob, maxBodyBytes: max_body_bytes }),
      };
    }
    return { ok: true, enabled: true, rules: record.network.listCaptureRules() };
  }

  networkBody({ session_id, tab_id, id, max_bytes = 20000, cursor = 0 } = {}) {
    const session = this.registry.requireSession(session_id);
    const record = this.registry.getTabRecord(session, tab_id);
    const bodyId = String(id ?? "");
    const meta = this._captureMeta(record).get(bodyId) ?? null;
    const recordBody = record.network.getBody(bodyId, { maxBytes: MAX_TAB_CAPTURE_BYTES });
    if (!recordBody) {
      if (meta?.capture_status) {
        return {
          id: bodyId,
          mime: meta.mime ?? "",
          body: "",
          truncated: false,
          capture_status: meta.capture_status,
          cursor: Math.max(0, Number(cursor) || 0),
          next_cursor: null,
        };
      }
      throw agentError("not_found", `No captured response body for network entry ${bodyId}`);
    }
    const start = Math.max(0, Math.floor(Number(cursor) || 0));
    const limit = Math.max(1, Math.min(MAX_TAB_CAPTURE_BYTES, Math.floor(Number(max_bytes) || 20000)));
    const encoded = new TextEncoder().encode(recordBody.body);
    const end = Math.min(encoded.byteLength, start + limit);
    const text = new TextDecoder("utf-8", { fatal: false }).decode(encoded.subarray(start, end));
    const next = end < encoded.byteLength ? end : null;
    return {
      id: bodyId,
      mime: recordBody.mime,
      body: text,
      truncated: Boolean(recordBody.truncated || next != null),
      capture_status: meta?.capture_status ?? "captured",
      cursor: start,
      next_cursor: next,
    };
  }

  consoleLog({ session_id, tab_id, since_gen = 0, levels = null, max_entries = 50 } = {}) {
    const session = this.registry.requireSession(session_id);
    const record = this.registry.getTabRecord(session, tab_id);
    return record.console.query({
      sinceGen: since_gen,
      levels,
      maxEntries: max_entries,
    });
  }
}

export { MAX_CAPTURE_RULES_PER_TAB };
