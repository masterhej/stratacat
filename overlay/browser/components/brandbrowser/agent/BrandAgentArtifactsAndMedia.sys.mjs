import { FileUtils } from "resource://gre/modules/FileUtils.sys.mjs";
import {
  agentError,
  numberOrZero,
} from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";
import {
  assertNotSymlink,
  computeFileSha256Hex,
  createZipArchive,
  ensurePrivateDir0700,
  isPathWithinRoot,
  resolveConfinedPath,
  sharedSerializedPathWriter,
  writePrivateFileAtomic,
} from "resource:///modules/brandbrowser/agent/BrandAgentStorageIO.sys.mjs";
import { BrandAgentRegistry } from "resource:///modules/brandbrowser/agent/BrandAgentRegistry.sys.mjs";
import { BrandAgentPolicyEnforcer } from "resource:///modules/brandbrowser/agent/BrandAgentPolicyEnforcer.sys.mjs";
import { BrandAgentTabController } from "resource:///modules/brandbrowser/agent/BrandAgentTabController.sys.mjs";
import { BrandAgentDialogsAndAuth } from "resource:///modules/brandbrowser/agent/BrandAgentDialogsAndAuth.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { BrandAgentFileBroker } from "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs";
import {
  ensureBrandDownloadRoot,
  resolveBrandDownloadRoot,
  resolveBrandUploadRoot,
} from "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs";
import {
  sanitizeTraceEvent,
} from "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs";
import {
  isSubframeAllowed,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";

const lazy = {};
if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.defineESModuleGetters === "function") {
  ChromeUtils.defineESModuleGetters(lazy, {
    BrandAgentAudit: "resource:///modules/brandbrowser/BrandAgentAudit.sys.mjs",
    Downloads: "resource://gre/modules/Downloads.sys.mjs",
  });
}

const MAX_DIRECT_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_STAGED_FILES = 64;
const MAX_STAGED_BYTES = 512 * 1024 * 1024;
const MAX_SESSION_DOWNLOADS = 500;
const SECRET_METHODS = new Set([
  "input.fill_secret",
  "input.inspect_secret_target",
  "input.fill_http_auth",
  "input.batch_continue",
  "credential.fill",
  "credential.generate_password",
]);
const SECRET_BATCH_ACTIONS = new Set(["fill_secret", "fill_credential", "generate_password"]);
const BEFORE_SHOT_METHODS = new Set([
  "tab.navigate",
  "input.click",
  "input.hover",
  "input.drag",
  "input.scroll",
  "input.fill",
  "input.insert_text",
  "input.press_key",
  "input.select_option",
  "input.batch",
  "file.upload",
  "page.evaluate",
]);
const TRACE_OK_OUTCOMES = new Set(["done", "ready", "matched", "ok", "filled", "loaded"]);
const MAX_SCREENSHOT_DIM = 16384;
const MAX_TRACE_LINES = 5000;
const MAX_TRACE_ARTIFACTS = 200;
const PDF_MAGIC = Object.freeze([0x25, 0x50, 0x44, 0x46]); // %PDF

function base64EncodeBytes(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

function isWindowsPlatform() {
  try {
    return typeof Services !== "undefined" && Services?.appinfo?.OS === "WINNT";
  } catch {
    return false;
  }
}

export class BrandAgentArtifactsAndMedia {
  constructor({
    registry = null,
    policyEnforcer = null,
    tabController = null,
    dialogsAndAuth = null,
    catalog = null,
    fileBroker = null,
    writer = sharedSerializedPathWriter,
    actorResolver = null,
    tabResolver = null,
    isWindowAuthorized = null,
    assertSessionMutable = null,
    performInput = null,
    captureScreenshotHook = null,
    now = () => Date.now(),
  } = {}) {
    this.registry = registry ?? new BrandAgentRegistry({ now });
    this.policyEnforcer = policyEnforcer ?? new BrandAgentPolicyEnforcer({ registry: this.registry, catalog });
    this.tabController = tabController ?? new BrandAgentTabController({
      registry: this.registry,
      policyEnforcer: this.policyEnforcer,
      catalog,
      now,
    });
    this.dialogsAndAuth = dialogsAndAuth ?? new BrandAgentDialogsAndAuth({
      registry: this.registry,
      policyEnforcer: this.policyEnforcer,
      now,
    });
    this.catalog = catalog ?? BrandCatalog;
    this.fileBroker = fileBroker ?? BrandAgentFileBroker;
    this.writer = writer;
    this._actorResolver = typeof actorResolver === "function"
      ? actorResolver
      : record => this.tabController._actorForTab(record);
    this._tabResolver = typeof tabResolver === "function"
      ? tabResolver
      : (session, tabId) => this.registry.getTabRecord(session, tabId);
    this._isWindowAuthorized = typeof isWindowAuthorized === "function"
      ? isWindowAuthorized
      : global => this.policyEnforcer.isWindowAuthorized(global);
    this._assertSessionMutable = typeof assertSessionMutable === "function"
      ? assertSessionMutable
      : () => {};
    this._performInput = typeof performInput === "function" ? performInput : null;
    this._captureScreenshotHook = typeof captureScreenshotHook === "function" ? captureScreenshotHook : null;
    this._now = now;

    this._downloadsList = null;
    this._downloadsView = null;
    this._trackedDownloads = new WeakMap();
    this._nextDownloadSeq = 0;
    this._traceShotSeq = 0;
    this._cancelledSessions = new Set();
    this._pendingDownloadTasks = new Set();
    this._pendingTraceTasksBySession = new Map();
  }

  _tab(session, tabId) {
    return this._tabResolver(session, tabId);
  }

  _actorForTab(record) {
    return this._actorResolver(record);
  }

  _actorContext(session, record) {
    if (!session || !record) {
      throw agentError("invalid_params", "Tab-scoped actor calls require both session and tab record");
    }
    return {
      jobOwnerId: session.jobOwnerId,
      leaseEpoch: record.leaseEpoch ?? session.leaseEpoch,
    };
  }

  _uploadRootFor(session) {
    return String(
      session?.uploadRoot ||
      resolveBrandUploadRoot(session?.brandUuid) ||
      this.catalog?.getCachedBrand?.(session?.brandUuid)?.uploadDir ||
      "",
    );
  }

  _withUploadRoot(session, error) {
    const uploadRoot = this._uploadRootFor(session);
    const err = error instanceof Error
      ? error
      : agentError("stage_failed", String(error ?? "Upload failed"), { upload_root: uploadRoot });
    if (!err.agentCode) {
      err.agentCode = "stage_failed";
    }
    err.agentData = { ...(err.agentData ?? {}), upload_root: uploadRoot };
    err.upload_root = uploadRoot;
    return err;
  }

  async ensureSessionDownloadDir(session) {
    let downloadRoot = "";
    try {
      downloadRoot = await ensureBrandDownloadRoot(session.brandUuid);
    } catch {
      downloadRoot = resolveBrandDownloadRoot(session.brandUuid) ??
        this.catalog?.getCachedBrand?.(session.brandUuid)?.downloadDir ?? "";
    }
    if (!downloadRoot) {
      throw agentError("download_root_unavailable", "Brand download_root is not configured");
    }
    const safeSessionId = String(session.id ?? "").replace(/[^a-zA-Z0-9_-]/gu, "");
    if (!safeSessionId) {
      throw agentError("invalid_params", "Invalid session identifier", { rpcCode: -32602 });
    }
    const sessionDir = PathUtils.join(downloadRoot, safeSessionId);
    await ensurePrivateDir0700(sessionDir);
    return sessionDir;
  }

  async resolveConfinedArtifactPath(session, relPath, fallbackName) {
    const sessionDir = await this.ensureSessionDownloadDir(session);
    let basePath;
    try {
      try {
        assertNotSymlink(sessionDir, "artifact", { checkParents: false });
      } catch (symErr) {
        if (symErr?.agentCode === "symlink_rejected") {
          throw agentError("path_outside_root", "Session download directory cannot be a symlink");
        }
        throw symErr;
      }
      const base = new FileUtils.File(sessionDir);
      base.normalize?.();
      basePath = base.path || sessionDir;
    } catch (ex) {
      if (ex?.agentCode) {
        throw ex;
      }
      throw agentError("path_outside_root", `Unable to canonicalize download directory: ${ex?.message ?? String(ex)}`);
    }

    const assertInsideBase = (candidatePath, { rejectSymlink = true } = {}) => {
      try {
        if (rejectSymlink) {
          try {
            assertNotSymlink(candidatePath, "artifact", { checkParents: false });
          } catch (symErr) {
            if (symErr?.agentCode === "symlink_rejected") {
              throw agentError("path_outside_root", "Symlinks are not permitted inside artifact paths");
            }
            throw symErr;
          }
        }
        const f = new FileUtils.File(candidatePath);
        if (typeof f.exists === "function" ? f.exists() : true) {
          f.normalize?.();
          if (f.path && !isPathWithinRoot(basePath, f.path, { allowEqual: true })) {
            throw agentError("path_outside_root", "Resolved artifact path escapes download_root");
          }
        } else if (!isPathWithinRoot(basePath, candidatePath, { allowEqual: true })) {
          throw agentError("path_outside_root", "Artifact path escapes download_root");
        }
      } catch (ex) {
        if (ex?.agentCode) {
          throw ex;
        }
        throw agentError("path_outside_root", `Unable to verify path confinement: ${ex?.message ?? String(ex)}`);
      }
    };

    const raw = String(relPath ?? "").trim() || String(fallbackName ?? "");
    if (!raw || raw.startsWith("/") || raw.includes("\\") || raw.includes("\0")) {
      throw agentError("path_outside_root", "Artifact path must be a relative path inside download_root", { rpcCode: -32602 });
    }
    const segments = raw.split("/");
    for (const seg of segments) {
      if (!seg || seg === "." || seg === ".." || /[\x00-\x1f]/u.test(seg)) {
        throw agentError("path_outside_root", "Artifact path contains disallowed path segments", { rpcCode: -32602 });
      }
    }

    let currentDir = basePath;
    for (let i = 0; i < segments.length - 1; i++) {
      currentDir = PathUtils.join(currentDir, segments[i]);
      assertInsideBase(currentDir, { rejectSymlink: true });
      let info = null;
      try {
        info = await IOUtils.stat(currentDir);
      } catch {}
      if (info && info.type !== "directory") {
        throw agentError("path_outside_root", "Artifact parent path is not a directory");
      }
      if (!info) {
        await ensurePrivateDir0700(currentDir);
      }
      assertInsideBase(currentDir, { rejectSymlink: true });
    }
    const targetPath = PathUtils.join(currentDir, segments[segments.length - 1]);
    assertInsideBase(targetPath, { rejectSymlink: true });
    return targetPath;
  }

  async capturePageScreenshot(session, {
    tab_id,
    ref = null,
    padding = 0,
    full_page = false,
    annotate = false,
    format = "png",
    quality = 0.85,
    max_width = null,
    save_to = "inline",
    filename = null,
  } = {}) {
    const record = this._tab(session, tab_id);
    if (record.state === "handoff" || record.phase === "handoff") {
      throw agentError("read_blocked_handoff", "Agent screenshots are blocked while tab is handed off to a human", {
        tab_id: record.id,
        handoff_id: record.handoffId ?? null,
      });
    }
    if (record.state === "suspended" || record.phase === "suspended" || record.ownership === "human") {
      throw agentError("human_owned", "Tab is currently controlled by the human operator", { tab_id: record.id });
    }
    if (record.authPhase) {
      throw agentError("auth_phase_active", "Agent screenshots are blocked during protected credential entry", { tab_id: record.id });
    }
    const global = record.browser?.browsingContext?.currentWindowGlobal;
    if (!global?.drawSnapshot) {
      throw agentError("screenshot_unavailable", "drawSnapshot is unavailable for this tab");
    }
    const canCapture = () => {
      if (record.browser.browsingContext?.currentWindowGlobal !== global) {
        return false;
      }
      if (record.state !== "active" || record.authPhase || (record.ownership ?? "agent") !== "agent") {
        return false;
      }
      return numberOrZero(global.browsingContext?.agentJobOwnerId) === numberOrZero(session.jobOwnerId) &&
        this._isWindowAuthorized(global);
    };
    if (!canCapture()) {
      throw agentError("origin_not_allowed", "The tab document is outside this lease");
    }

    const actor = this._actorForTab(record);
    let annotations = [];
    let crop = null;
    let snapshotRect = null;
    let fullPageScroll = { x: 0, y: 0 };
    let fullPageTruncated = false;

    if (ref) {
      const inspected = await actor?.inspectRef?.(
        { ref, scrollIntoView: true },
        { ...this._actorContext(session, record), snapshotGen: record.snapshotGen },
      );
      if (inspected?.outcome !== "ready" || !inspected.box) {
        return { outcome: inspected?.outcome ?? "stale_ref" };
      }
      crop = inspected.box;
      if (annotate && inspected.interactive) {
        annotations.push({ ref, box: crop });
      }
    } else {
      if (full_page && actor?.scrollDimensions) {
        const dims = await actor.scrollDimensions(this._actorContext(session, record));
        if (dims?.outcome === "ready" && dims.width > 0 && dims.height > 0) {
          if (dims.height > MAX_SCREENSHOT_DIM || dims.width > MAX_SCREENSHOT_DIM) {
            fullPageTruncated = true;
          }
          const capW = Math.min(MAX_SCREENSHOT_DIM, Math.max(1, Math.round(dims.width)));
          const capH = Math.min(MAX_SCREENSHOT_DIM, Math.max(1, Math.round(dims.height)));
          fullPageScroll = { x: numberOrZero(dims.scroll_x), y: numberOrZero(dims.scroll_y) };
          const RectCtor = record.window?.DOMRect ?? globalThis.DOMRect;
          snapshotRect = RectCtor
            ? new RectCtor(0, 0, capW, capH)
            : { x: 0, y: 0, width: capW, height: capH, left: 0, top: 0, right: capW, bottom: capH };
        }
      }
      if (annotate && actor?.collectAnnotations) {
        annotations = await actor.collectAnnotations(this._actorContext(session, record));
      }
    }
    if (!canCapture()) {
      throw agentError("lease_revoked", "Document changed before capture");
    }

    const bitmap = await global.drawSnapshot(snapshotRect, 1, "white", Boolean(snapshotRect));
    try {
      if (!canCapture()) {
        throw agentError("lease_revoked", "Document changed during capture");
      }
      const sourceWidth = bitmap.width;
      const sourceHeight = bitmap.height;
      if (crop && (crop.width <= 0 || crop.height <= 0 ||
          Math.min(sourceWidth, crop.x + crop.width) <= Math.max(0, crop.x) ||
          Math.min(sourceHeight, crop.y + crop.height) <= Math.max(0, crop.y))) {
        return { outcome: "not_visible" };
      }
      const pad = crop ? Math.max(0, Math.min(128, Math.floor(Number(padding) || 0))) : 0;
      const sx = crop ? Math.max(0, crop.x - pad) : 0;
      const sy = crop ? Math.max(0, crop.y - pad) : 0;
      const right = crop ? Math.min(sourceWidth, crop.x + crop.width + pad) : sourceWidth;
      const bottom = crop ? Math.min(sourceHeight, crop.y + crop.height + pad) : sourceHeight;
      if (right <= sx || bottom <= sy) {
        return { outcome: "not_visible" };
      }
      const sw = right - sx;
      const sh = bottom - sy;
      let width = Math.max(1, Math.round(sw));
      let height = Math.max(1, Math.round(sh));
      let scale = 1;
      const requestedMaxWidth = Number.isInteger(max_width) && max_width >= 16 ? max_width : null;
      if (requestedMaxWidth && width > requestedMaxWidth) {
        scale = requestedMaxWidth / width;
        width = requestedMaxWidth;
        height = Math.max(1, Math.round(sh * scale));
      }
      const hostWindow = record.window ?? (typeof Services !== "undefined" ? Services.wm?.getMostRecentBrowserWindow?.() : null);
      const hostDoc = hostWindow?.document ?? null;
      let canvas;
      if (hostDoc) {
        canvas = hostDoc.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
        canvas.width = width;
        canvas.height = height;
      } else if (typeof OffscreenCanvas === "function") {
        canvas = new OffscreenCanvas(width, height);
      } else {
        throw agentError("screenshot_unavailable", "No canvas available for screenshot capture");
      }
      const context = canvas.getContext("2d");
      context.drawImage(bitmap, sx, sy, sw, sh, 0, 0, width, height);
      if (annotations.length) {
        let canDrawLabels = true;
        try {
          context.font = "12px sans-serif";
        } catch {
          canDrawLabels = false;
        }
        const offsetX = snapshotRect ? fullPageScroll.x : 0;
        const offsetY = snapshotRect ? fullPageScroll.y : 0;
        for (const node of annotations) {
          const x = (node.box.x + offsetX - sx) * scale;
          const y = (node.box.y + offsetY - sy) * scale;
          const w = node.box.width * scale;
          const h = node.box.height * scale;
          context.strokeStyle = "#e52a4d";
          context.lineWidth = 2;
          context.strokeRect(x, y, w, h);
          if (canDrawLabels) {
            context.fillStyle = "#a61634";
            context.fillRect(x, y, context.measureText(node.ref).width + 6, 16);
            context.fillStyle = "white";
            context.fillText(node.ref, x + 3, y + 12);
          }
        }
      }
      const mimeType = format === "jpeg"
        ? "image/jpeg"
        : format === "webp"
          ? "image/webp"
          : "image/png";
      const encQuality = Math.min(1, Math.max(0.1, Number(quality) || 0.85));
      const blob = canvas.convertToBlob
        ? await canvas.convertToBlob({ type: mimeType, quality: encQuality })
        : await new Promise(resolve => canvas.toBlob(resolve, mimeType, encQuality));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const resolvedMime = blob.type || mimeType;
      const truncatedField = fullPageTruncated ? { truncated: true } : {};

      if (save_to === "download_root") {
        const ext = format === "jpeg" ? "jpg" : format === "webp" ? "webp" : "png";
        const defaultName = `screenshot-${this._now()}.${ext}`;
        const targetPath = await this.resolveConfinedArtifactPath(session, filename, defaultName);
        await writePrivateFileAtomic(targetPath, bytes, { mode: 0o600 });
        return {
          mime_type: resolvedMime,
          width,
          height,
          bytes: bytes.byteLength,
          path: targetPath,
          ...truncatedField,
        };
      }
      return {
        mime_type: resolvedMime,
        width,
        height,
        data_base64: base64EncodeBytes(bytes),
        ...truncatedField,
      };
    } finally {
      try {
        bitmap.close?.();
      } catch {}
    }
  }

  async captureAgentWatchFrame(uuid, tabId = null) {
    const sessions = this.registry.sessionsForBrand(uuid);
    if (!sessions.length) {
      return null;
    }
    let session = sessions[0];
    let record = null;
    if (tabId) {
      for (const candidate of sessions) {
        if (candidate.tabs.has(String(tabId))) {
          session = candidate;
          record = candidate.tabs.get(String(tabId));
          break;
        }
      }
    } else {
      for (const candidate of sessions) {
        record = Array.from(candidate.tabs.values())[0] ?? null;
        if (record) {
          session = candidate;
          break;
        }
      }
    }
    if (!record) {
      return null;
    }
    const capture = this._captureScreenshotHook ?? ((s, opts) => this.capturePageScreenshot(s, opts));
    return capture(session, {
      session_id: session.id,
      tab_id: record.id,
      format: "webp",
      quality: 0.72,
    });
  }

  async savePagePdf(session, {
    tab_id,
    path_in_download_root,
    print_backgrounds = true,
  } = {}) {
    const record = this._tab(session, tab_id);
    const bc = record.browser?.browsingContext;
    const global = bc?.currentWindowGlobal;
    if (!bc || typeof bc.print !== "function" || !global) {
      throw agentError("pdf_unavailable", "Print-to-PDF backend is unavailable for this tab");
    }
    const canPrint = () =>
      record.browser?.browsingContext?.currentWindowGlobal === global &&
      numberOrZero(global.browsingContext?.agentJobOwnerId) === numberOrZero(session.jobOwnerId) &&
      this._isWindowAuthorized(global);
    if (!canPrint()) {
      throw agentError("origin_not_allowed", "The tab document is outside this lease");
    }
    const targetPath = await this.resolveConfinedArtifactPath(session, path_in_download_root, `page-${this._now()}.pdf`);
    if (!canPrint()) {
      throw agentError("lease_revoked", "Document changed before PDF render");
    }
    const pss = Cc?.["@mozilla.org/gfx/printsettings-service;1"]?.getService?.(Ci.nsIPrintSettingsService);
    if (!pss) {
      throw agentError("pdf_unavailable", "Print settings service is unavailable");
    }
    const settings = pss.createNewPrintSettings();
    settings.isInitializedFromPrinter = true;
    settings.isInitializedFromPrefs = true;
    settings.outputFormat = Ci.nsIPrintSettings.kOutputFormatPDF;
    settings.printerName = "stratacat-agent";
    settings.printSilent = true;
    if (Ci?.nsIPrintSettings?.kPaperSizeInches !== undefined) {
      settings.paperSizeUnit = Ci.nsIPrintSettings.kPaperSizeInches;
    }
    settings.paperWidth = 8.5;
    settings.paperHeight = 11.0;
    settings.usePageRuleSizeAsPaperSize = true;
    settings.marginTop = 0.4;
    settings.marginBottom = 0.4;
    settings.marginLeft = 0.4;
    settings.marginRight = 0.4;
    settings.printBGColors = Boolean(print_backgrounds);
    settings.printBGImages = Boolean(print_backgrounds);
    settings.scaling = 1.0;
    settings.shrinkToFit = true;
    settings.headerStrCenter = "";
    settings.headerStrLeft = "";
    settings.headerStrRight = "";
    settings.footerStrCenter = "";
    settings.footerStrLeft = "";
    settings.footerStrRight = "";
    settings.unwriteableMarginTop = 0;
    settings.unwriteableMarginLeft = 0;
    settings.unwriteableMarginBottom = 0;
    settings.unwriteableMarginRight = 0;

    // Prefer in-memory kOutputDestinationStream (matching Firefox remote/shared/PDF.sys.mjs)
    // to avoid GTK's /tmp spool file and write atomically with 0600 permissions.
    const canStream = Boolean(
      Cc?.["@mozilla.org/storagestream;1"] &&
      Cc?.["@mozilla.org/binaryinputstream;1"] &&
      Ci?.nsIStorageStream &&
      Ci?.nsIBinaryInputStream &&
      Ci?.nsIPrintSettings?.kOutputDestinationStream !== undefined,
    );
    if (canStream) {
      const storageStream = Cc["@mozilla.org/storagestream;1"].createInstance(Ci.nsIStorageStream);
      storageStream.init(4096, 0xffffffff);
      settings.outputDestination = Ci.nsIPrintSettings.kOutputDestinationStream;
      settings.outputStream = storageStream.getOutputStream(0);
      try {
        await bc.print(settings);
      } catch (ex) {
        try { storageStream.close(); } catch {}
        if (ex?.agentCode) {
          throw ex;
        }
        throw agentError("pdf_unavailable", `PDF render failed: ${ex?.message ?? String(ex)}`);
      }
      if (!canPrint()) {
        try { storageStream.close(); } catch {}
        throw agentError("lease_revoked", "Document changed during PDF render");
      }
      let pdfBytes;
      try {
        const binStream = Cc["@mozilla.org/binaryinputstream;1"].createInstance(Ci.nsIBinaryInputStream);
        binStream.setInputStream(storageStream.newInputStream(0));
        const available = binStream.available();
        pdfBytes = available > 0 ? new Uint8Array(binStream.readByteArray(available)) : new Uint8Array(0);
        binStream.close();
      } catch (ex) {
        throw agentError("pdf_unavailable", `Unable to read rendered PDF stream: ${ex?.message ?? String(ex)}`);
      } finally {
        try { storageStream.close(); } catch {}
      }
      if (pdfBytes.byteLength < PDF_MAGIC.length) {
        throw agentError("pdf_unavailable", "PDF render produced an empty or truncated file");
      }
      const validMagic = PDF_MAGIC.every((byte, idx) => pdfBytes[idx] === byte);
      if (!validMagic) {
        throw agentError("pdf_unavailable", "PDF render output failed %PDF header verification");
      }
      assertNotSymlink(targetPath, "PDF output", { checkParents: false });
      await writePrivateFileAtomic(targetPath, pdfBytes, { mode: 0o600, enforceParent0700: false });
      return {
        ok: true,
        path: targetPath,
        bytes: pdfBytes.byteLength,
      };
    }

    const parentDir = typeof PathUtils?.parent === "function" ? PathUtils.parent(targetPath) : "";
    const leafName = typeof PathUtils?.filename === "function" ? PathUtils.filename(targetPath) : "page.pdf";
    const tmpPath = parentDir && typeof IOUtils.createUniqueFile === "function"
      ? await IOUtils.createUniqueFile(parentDir, `.${leafName}.tmp`, 0o600)
      : `${targetPath}.${this._now()}.tmp`;
    const cleanupTmp = async () => {
      try {
        await IOUtils.remove?.(tmpPath, { ignoreAbsent: true });
      } catch {}
    };
    settings.outputDestination = Ci.nsIPrintSettings.kOutputDestinationFile;
    settings.toFileName = tmpPath;
    try {
      await bc.print(settings);
    } catch (ex) {
      await cleanupTmp();
      if (ex?.agentCode) {
        throw ex;
      }
      throw agentError("pdf_unavailable", `PDF render failed: ${ex?.message ?? String(ex)}`);
    }

    if (!canPrint()) {
      await cleanupTmp();
      throw agentError("lease_revoked", "Document changed during PDF render");
    }
    // Verify rendered PDF exists, has nonzero size, and begins with %PDF magic (#47).
    let stat;
    try {
      stat = await IOUtils.stat(tmpPath);
    } catch {
      await cleanupTmp();
      throw agentError("pdf_unavailable", "PDF render did not produce an output file");
    }
    assertNotSymlink(tmpPath, "temporary PDF output", { checkParents: false });
    if (!isWindowsPlatform() && typeof IOUtils.setPermissions === "function") {
      try {
        await IOUtils.setPermissions(tmpPath, 0o600);
      } catch (ex) {
        await cleanupTmp();
        throw agentError("internal_error", `Unable to enforce 0600 permissions on PDF output: ${ex?.message ?? ex}`);
      }
    }
    const bytes = Number(stat?.size) || 0;
    if (bytes < PDF_MAGIC.length) {
      await cleanupTmp();
      throw agentError("pdf_unavailable", "PDF render produced an empty or truncated file");
    }
    let header;
    try {
      header = await IOUtils.read(tmpPath, { maxBytes: 4 });
    } catch {
      await cleanupTmp();
      throw agentError("pdf_unavailable", "Unable to verify rendered PDF output");
    }
    const validMagic = header && header.byteLength >= 4 &&
      PDF_MAGIC.every((byte, idx) => header[idx] === byte);
    if (!validMagic) {
      await cleanupTmp();
      throw agentError("pdf_unavailable", "PDF render output failed %PDF header verification");
    }
    assertNotSymlink(targetPath, "PDF output");
    try {
      if (typeof IOUtils.move === "function") {
        await IOUtils.move(tmpPath, targetPath);
      } else {
        const pdfBytes = await IOUtils.read(tmpPath);
        await writePrivateFileAtomic(targetPath, pdfBytes, { mode: 0o600 });
        await cleanupTmp();
      }
      if (!isWindowsPlatform() && typeof IOUtils.setPermissions === "function") {
        await IOUtils.setPermissions(targetPath, 0o600);
      }
    } catch (ex) {
      await cleanupTmp();
      if (ex?.agentCode) {
        throw ex;
      }
      throw agentError("internal_error", `Unable to finalize PDF output: ${ex?.message ?? ex}`);
    }

    return {
      ok: true,
      path: targetPath,
      bytes,
    };
  }

  async stageFile(session, filePath) {
    try {
      const usedBytes = [...(session.stagedAssets?.values?.() ?? [])].reduce((sum, asset) => sum + asset.size, 0);
      const remaining = MAX_STAGED_BYTES - usedBytes;
      if ((session.stagedAssets?.size ?? 0) >= MAX_STAGED_FILES || remaining <= 0) {
        throw agentError("staging_quota", "Session staging quota exhausted");
      }
      const asset = await this.fileBroker.stageFile(session, filePath, remaining);
      if (asset.size > remaining) {
        await this.fileBroker.removeAsset?.(session.id, asset).catch(() => {});
        throw agentError("staging_quota", "Session staging quota exceeded");
      }
      session.stagedAssets.set(asset.asset_id, asset);
      return {
        asset_id: asset.asset_id,
        name: asset.name,
        size: asset.size,
        sha256: asset.sha256,
      };
    } catch (ex) {
      throw this._withUploadRoot(session, ex);
    }
  }

  async _assetPayload(session, asset) {
    try {
      const data = await IOUtils.read(asset.path, { maxBytes: asset.size + 1 });
      if (data.length !== asset.size) {
        throw agentError("asset_changed", "Staged asset size changed");
      }
      let type = "application/octet-stream";
      try {
        type = Cc["@mozilla.org/mime;1"].getService(Ci.nsIMIMEService)
          .getTypeFromFile(new FileUtils.File(asset.path)) || "application/octet-stream";
      } catch {}
      return { name: asset.name, bytes: data, type };
    } catch (ex) {
      throw this._withUploadRoot(session, ex);
    }
  }

  async uploadFiles(session, params) {
    try {
      const record = this._tab(session, params.tab_id);
      const assetIds = new Set(Array.isArray(params.asset_ids) ? params.asset_ids.map(String) : []);
      const paths = [
        ...(typeof params.path === "string" && params.path ? [params.path] : []),
        ...(Array.isArray(params.paths) ? params.paths : []),
      ];
      if (!assetIds.size && !paths.length) {
        throw agentError("invalid_params", "file.upload requires path, paths, or asset_ids", { rpcCode: -32602 });
      }
      const assets = [];
      for (const assetId of assetIds) {
        const asset = session.stagedAssets?.get?.(assetId);
        if (!asset) {
          throw agentError("asset_not_found", `Unknown staged asset: ${assetId}`);
        }
        assets.push(asset);
      }
      const actor = this._actorForTab(record);
      if (!actor) {
        throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
      }
      const inspected = await actor.inspectRef({ ref: params.ref }, {
        ...this._actorContext(session, record),
        snapshotGen: record.snapshotGen,
      });
      if (inspected?.outcome !== "ready") {
        return inspected ?? { outcome: "stale_ref" };
      }
      let resolvedTarget = null;
      if (!params.drop && !inspected.is_file_input && typeof actor.resolveUploadTarget === "function") {
        const target = await actor.resolveUploadTarget({ ref: params.ref }, {
          ...this._actorContext(session, record),
          snapshotGen: record.snapshotGen,
        });
        if (target?.outcome === "ready") {
          resolvedTarget = target.is_file_input ? target : null;
        } else if (target?.outcome !== "not_file_input") {
          return target ?? { outcome: "stale_ref" };
        }
      }
      const input = resolvedTarget ?? inspected;
      if (input.is_file_input && !input.multiple && assets.length + paths.length > 1) {
        return { outcome: "multiple_not_allowed" };
      }
      const added = [];
      let completed = false;
      let uploadThrew = false;
      try {
        for (const p of paths) {
          const curRecord = this._tab(session, params.tab_id);
          this._assertSessionMutable(session, curRecord);
          const { asset_id } = await this.stageFile(session, p);
          const asset = session.stagedAssets.get(asset_id);
          added.push(asset);
          assets.push(asset);
        }
        this._tab(session, params.tab_id);
        const result = await this._uploadStagedFiles(session, record, actor, inspected, params, assets, resolvedTarget);
        completed = result?.outcome === "done";
        return result;
      } catch (ex) {
        uploadThrew = true;
        throw ex;
      } finally {
        if (!completed) {
          const cleanups = await Promise.allSettled(added.map(async asset => {
            await this.fileBroker.removeAsset?.(session.id, asset);
            session.stagedAssets.delete(asset.asset_id);
          }));
          for (const cleanup of cleanups) {
            if (cleanup.status === "rejected") {
              if (!uploadThrew) {
                throw cleanup.reason;
              }
              console.error?.("Failed to remove staged upload", cleanup.reason);
            }
          }
        }
      }
    } catch (ex) {
      throw this._withUploadRoot(session, ex);
    }
  }

  async _uploadStagedFiles(session, record, actor, inspected, params, assets, resolvedTarget = null) {
    const totalBytes = assets.reduce((total, asset) => total + asset.size, 0);
    const inferMime = asset => {
      try {
        return Cc["@mozilla.org/mime;1"].getService(Ci.nsIMIMEService)
          .getTypeFromFile(new FileUtils.File(asset.path)) || "application/octet-stream";
      } catch {
        return "application/octet-stream";
      }
    };
    const files = assets.map(asset => ({
      asset_id: asset.asset_id,
      name: asset.name,
      bytes: asset.size,
      size: asset.size,
      mime: inferMime(asset),
      sha256: asset.sha256,
    }));
    if (params.drop) {
      if (totalBytes > MAX_DIRECT_UPLOAD_BYTES) {
        throw agentError("staging_quota", "Total drop upload size exceeds direct upload limit");
      }
      const payloads = await Promise.all(assets.map(asset => this._assetPayload(session, asset)));
      const dropRec = this._tab(session, params.tab_id);
      this._assertSessionMutable(session, dropRec);
      const dropped = await this.dialogsAndAuth.raceWithTabSignals(
        session,
        record,
        () => actor.directUpload({ ref: params.ref, assets: payloads, drop: true }, {
          ...this._actorContext(session, record),
          snapshotGen: record.snapshotGen,
        }),
        { allowSuspended: true },
      );
      return dropped?.outcome === "done" ? { outcome: "done", dropped: true, files } : dropped;
    }
    if ((inspected.is_file_input || resolvedTarget) && totalBytes <= MAX_DIRECT_UPLOAD_BYTES) {
      const ref = resolvedTarget?.target_ref ?? params.ref;
      const payloads = await Promise.all(assets.map(asset => this._assetPayload(session, asset)));
      const directRec = this._tab(session, params.tab_id);
      this._assertSessionMutable(session, directRec);
      const direct = await this.dialogsAndAuth.raceWithTabSignals(
        session,
        record,
        () => actor.directUpload({ ref, assets: payloads, drop: false }, {
          ...this._actorContext(session, record),
          snapshotGen: record.snapshotGen,
        }),
        { allowSuspended: true },
      );
      if (direct?.outcome !== "unsupported") {
        if (direct?.outcome !== "done") {
          return direct;
        }
        const targetRef = direct.target_ref ?? resolvedTarget?.target_ref;
        return { outcome: "done", ...(targetRef ? { target_ref: targetRef } : {}), files };
      }
    }
    this._assertSessionMutable(session, record);
    const grant = this.fileBroker.armChooserGrant({
      jobOwnerId: session.jobOwnerId,
      leaseEpoch: record.leaseEpoch ?? session.leaseEpoch,
      userContextId: session.userContextId,
      browsingContextId: inspected.browsing_context_id,
      innerWindowId: numberOrZero(inspected.inner_window_id),
      principalOrigin: inspected.principal_origin ?? "",
      actionId: this.fileBroker.makeActionId(),
      paths: assets.map(asset => asset.path),
    });
    try {
      const clicked = await this._performInput(session, "click", params, grant);
      if (clicked?.outcome !== "done") {
        return clicked;
      }
      return { outcome: "done", files };
    } finally {
      this.fileBroker.cancelChooserGrants?.(session.jobOwnerId, record.leaseEpoch ?? session.leaseEpoch);
    }
  }

  async resolveAgentDownloadDirectory(browsingContext) {
    const ownerId = numberOrZero(browsingContext?.top?.agentJobOwnerId ?? browsingContext?.agentJobOwnerId);
    if (!ownerId) {
      return "";
    }
    const session = this.registry.getSessionByJobOwnerId(ownerId);
    if (!session) {
      return "";
    }
    return this.ensureSessionDownloadDir(session);
  }

  async initDownloadsObserver() {
    if (this._downloadsView || !lazy.Downloads?.getList) {
      return;
    }
    try {
      const list = await lazy.Downloads.getList(lazy.Downloads.ALL);
      const view = {
        onDownloadAdded: download => { this.handleDownloadEvent(download, "added"); },
        onDownloadChanged: download => { this.handleDownloadEvent(download, "changed"); },
        onDownloadRemoved: () => {},
      };
      await list.addView(view);
      this._downloadsList = list;
      this._downloadsView = view;
    } catch (ex) {
      console.error?.("BrandAgentArtifactsAndMedia: unable to attach Downloads observer", ex);
    }
  }

  _matchSessionAndTabForDownload(download) {
    const bcId = numberOrZero(download?.source?.browsingContextId);
    const directBc = download?.source?.browsingContext ?? download?.browsingContext ?? null;
    if (directBc) {
      const found = this.registry.findTabByBrowsingContext(directBc);
      if (found?.session) {
        return { session: found.session, tabId: found.record?.id ?? null };
      }
      const ownerId = numberOrZero(directBc?.top?.agentJobOwnerId ?? directBc?.agentJobOwnerId);
      const sess = ownerId ? this.registry.getSessionByJobOwnerId(ownerId) : null;
      if (sess) {
        const explicitTabId = download?.source?.tabId ?? download?.tab_id ?? null;
        const tabId = explicitTabId && sess.tabs?.has?.(String(explicitTabId))
          ? String(explicitTabId)
          : (sess.tabs?.size === 1 ? Array.from(sess.tabs.keys())[0] : null);
        return { session: sess, tabId };
      }
    }
    if (bcId) {
      try {
        const bc = typeof BrowsingContext !== "undefined" ? BrowsingContext.get(bcId) : null;
        if (bc) {
          const found = this.registry.findTabByBrowsingContext(bc);
          if (found?.session) {
            return { session: found.session, tabId: found.record?.id ?? null };
          }
          const ownerId = numberOrZero(bc?.top?.agentJobOwnerId);
          const sess = ownerId ? this.registry.getSessionByJobOwnerId(ownerId) : null;
          if (sess) {
            const explicitTabId = download?.source?.tabId ?? download?.tab_id ?? null;
            const tabId = explicitTabId && sess.tabs?.has?.(String(explicitTabId))
              ? String(explicitTabId)
              : (sess.tabs?.size === 1 ? Array.from(sess.tabs.keys())[0] : null);
            return { session: sess, tabId };
          }
        }
      } catch {}
      for (const session of this.registry.sessions.values()) {
        for (const rec of session.tabs?.values?.() ?? []) {
          if (numberOrZero(rec.browser?.browsingContext?.id) === bcId) {
            return { session, tabId: rec.id };
          }
        }
      }
    }
    const targetPath = String(download?.target?.path ?? "");
    if (targetPath) {
      for (const session of this.registry.sessions.values()) {
        if (session.sessionDownloadDir && isPathWithinRoot(session.sessionDownloadDir, targetPath, { allowEqual: false })) {
          const explicitTabId = download?.source?.tabId ?? download?.tab_id ?? null;
          const tabId = explicitTabId && session.tabs?.has?.(String(explicitTabId))
            ? String(explicitTabId)
            : (session.tabs?.size === 1 ? Array.from(session.tabs.keys())[0] : null);
          return { session, tabId };
        }
      }
    }
    return { session: null, tabId: null };
  }

  isAgentDownload(input = {}) {
    if (!input) {
      return false;
    }
    if (this._trackedDownloads.has(input)) {
      return true;
    }
    const browsingContext =
      input.browsingContext ??
      input.loadInfo?.browsingContext ??
      input.source?.browsingContext ??
      input.browser?.browsingContext ??
      null;
    const owner = numberOrZero(
      browsingContext?.top?.agentJobOwnerId ?? input.top?.agentJobOwnerId ?? input.agentJobOwnerId,
    );
    if (owner) {
      return true;
    }
    return Boolean(this._matchSessionAndTabForDownload(input).session);
  }

  _setBoundedDownload(session, id, entry) {
    if (!(session.downloads instanceof Map)) {
      session.downloads = new Map();
    }
    session.downloads.delete(id);
    session.downloads.set(id, entry);
    while (session.downloads.size > MAX_SESSION_DOWNLOADS) {
      const oldestKey = session.downloads.keys().next().value;
      if (!oldestKey) {
        break;
      }
      session.downloads.delete(oldestKey);
    }
  }

  handleDownloadEvent(download, kind) {
    if (!download) {
      return;
    }
    let meta = this._trackedDownloads.get(download);
    let session = null;
    let tabId = null;
    if (meta) {
      session = this.registry.getSession(meta.sessionId);
      tabId = meta.tabId ?? null;
      if (session && !tabId) {
        const refreshed = this._matchSessionAndTabForDownload(download);
        if (refreshed.session === session && refreshed.tabId) {
          tabId = refreshed.tabId;
        }
      }
    } else {
      const matched = this._matchSessionAndTabForDownload(download);
      session = matched.session;
      tabId = matched.tabId;
    }
    if (!session || this._cancelledSessions.has(session.id) || this.registry.isTerminalSession(session)) {
      return;
    }
    if (!meta) {
      const id = `d${++this._nextDownloadSeq}`;
      meta = { id, sessionId: session.id, tabId, completedNotified: false };
      this._trackedDownloads.set(download, meta);
    } else if (!meta.tabId && tabId) {
      meta.tabId = tabId;
    }

    const targetPath = String(download.target?.path ?? "");
    const filename = targetPath
      ? (typeof PathUtils?.filename === "function" ? PathUtils.filename(targetPath) : targetPath.split(/[\\/]/u).pop())
      : "";
    const state = download.succeeded
      ? "complete"
      : download.canceled
        ? "canceled"
        : download.error
          ? "failed"
          : "in_progress";
    const entry = {
      id: meta.id,
      tab_id: meta.tabId ?? null,
      url: String(download.source?.url ?? ""),
      filename,
      path: targetPath,
      bytes: Number(download.currentBytes ?? download.totalBytes ?? 0) || 0,
      mime: String(download.contentType ?? "application/octet-stream"),
      state,
      sha256: session.downloads?.get?.(meta.id)?.sha256 ?? null,
      gen: ++session.downloadsGen,
    };
    this._setBoundedDownload(session, meta.id, entry);
    if (kind === "added") {
      session.events?.emit?.("download_started", { ...entry });
    }
    if (download.succeeded && !meta.completedNotified) {
      meta.completedNotified = true;
      const sessionId = session.id;
      const isCancelled = () => this._cancelledSessions.has(sessionId) || this.registry.isTerminalSession(session);
      const task = (async () => {
        if (targetPath && !isCancelled()) {
          let safeTarget = false;
          try {
            if (session.sessionDownloadDir && isPathWithinRoot(session.sessionDownloadDir, targetPath, { allowEqual: false })) {
              assertNotSymlink(targetPath, "download artifact", { checkParents: true, stopAtRoot: session.sessionDownloadDir });
              safeTarget = true;
            }
          } catch {}
          if (safeTarget && !isWindowsPlatform()) {
            try {
              await IOUtils.setPermissions?.(targetPath, 0o600);
            } catch {}
          }
          if (isCancelled()) return;
          if (safeTarget) {
            try {
              const stat = await IOUtils.stat(targetPath);
              entry.bytes = Number(stat.size) || entry.bytes;
            } catch {}
            if (isCancelled()) return;
            try {
              entry.sha256 = await computeFileSha256Hex(targetPath);
            } catch {}
          }
        }
        if (isCancelled()) {
          return;
        }
        entry.gen = ++session.downloadsGen;
        this._setBoundedDownload(session, meta.id, entry);
        session.events?.emit?.("download_completed", { ...entry });
        try {
          lazy.BrandAgentAudit?.record?.({
            session: session.id,
            client: session.clientName || session.clientId || "",
            brand: session.brandName,
            tab: entry.tab_id ?? "",
            method: "download.completed",
            url: entry.url,
            outcome: "ok",
          });
        } catch {}
      })().finally(() => {
        this._pendingDownloadTasks.delete(task);
      });
      this._pendingDownloadTasks.add(task);
    } else if ((download.error || download.canceled) && !meta.completedNotified) {
      meta.completedNotified = true;
      session.events?.emit?.("download_completed", { ...entry });
    }
  }

  listDownloads(session, { since_gen = 0, cursor = 0, limit = 100 } = {}) {
    const threshold = Math.max(0, Number(since_gen) || 0);
    const start = Math.max(0, Math.floor(Number(cursor) || 0));
    const maxItems = Math.max(1, Math.min(MAX_SESSION_DOWNLOADS, Math.floor(Number(limit) || 100)));
    const matching = [];
    for (const item of session.downloads?.values?.() ?? []) {
      if (item.gen > threshold) {
        matching.push({ ...item });
      }
    }
    const page = matching.slice(start, start + maxItems);
    const nextCursor = start + page.length < matching.length ? start + page.length : null;
    return {
      downloads: page,
      gen: session.downloadsGen ?? 0,
      cursor: start,
      next_cursor: nextCursor,
    };
  }

  async readDownload(session, { id, max_bytes = 65536, cursor = 0 } = {}) {
    const entry = session.downloads?.get?.(String(id ?? ""));
    if (!entry || !entry.path) {
      throw agentError("not_found", `Unknown download id: ${String(id ?? "")}`);
    }
    const sessionDir = await this.ensureSessionDownloadDir(session);
    const base = new FileUtils.File(sessionDir);
    base.normalize?.();
    const basePath = base.path || sessionDir;
    assertNotSymlink(entry.path, "download artifact", { checkParents: true, stopAtRoot: basePath });
    const target = new FileUtils.File(entry.path);
    target.normalize?.();
    const resolvedTarget = target.path || entry.path;
    if (!isPathWithinRoot(basePath, resolvedTarget, { allowEqual: false })) {
      throw agentError("path_outside_root", "Download file lies outside session download directory");
    }
    const start = Math.max(0, Math.floor(Number(cursor) || 0));
    const cap = Math.min(524288, Math.max(1, Math.floor(Number(max_bytes) || 65536)));
    const stat = await IOUtils.stat(resolvedTarget);
    if (stat?.type && stat.type !== "regular") {
      throw agentError("invalid_params", "Download target is not a regular file");
    }
    const totalBytes = Number(stat?.size) || 0;
    let raw;
    if (start >= totalBytes) {
      raw = new Uint8Array(0);
    } else if (start > 0) {
      raw = await IOUtils.read(resolvedTarget, { offset: start, maxBytes: cap });
    } else {
      raw = await IOUtils.read(resolvedTarget, { maxBytes: cap });
    }
    const text = new TextDecoder("utf-8", { fatal: false }).decode(raw);
    const nextOffset = start + raw.byteLength;
    const nextCursor = nextOffset < totalBytes ? nextOffset : null;
    return {
      id: entry.id,
      tab_id: entry.tab_id ?? null,
      filename: entry.filename,
      mime: entry.mime,
      text,
      truncated: nextCursor != null,
      bytes: totalBytes || raw.byteLength,
      cursor: start,
      next_cursor: nextCursor,
    };
  }

  _trackTraceArtifact(session, absPath) {
    if (!session || !absPath) {
      return;
    }
    if (!Array.isArray(session._traceArtifacts)) {
      session._traceArtifacts = [];
    }
    if (!session._traceArtifacts.includes(absPath)) {
      session._traceArtifacts.push(absPath);
      if (session._traceArtifacts.length > MAX_TRACE_ARTIFACTS) {
        session._traceArtifacts.shift();
      }
    }
  }

  async captureBeforeActionScreenshot(session, method, params) {
    if (!session?.trace || !params?.tab_id || !session.tabs?.has?.(String(params.tab_id))) {
      return null;
    }
    const rec = session.tabs.get(String(params.tab_id));
    if (!rec || rec.state !== "active" || rec.authPhase || (rec.ownership ?? "agent") !== "agent") {
      return null;
    }
    const safeMethod = String(method ?? "act").replace(/[^a-zA-Z0-9_-]/gu, "_");
    const filename = `traces/before-${this._now()}-${++this._traceShotSeq}-${safeMethod}.jpg`;
    const capture = this._captureScreenshotHook ?? ((s, opts) => this.capturePageScreenshot(s, opts));
    const shot = await capture(session, {
      tab_id: params.tab_id,
      format: "jpeg",
      quality: 0.65,
      max_width: 800,
      save_to: "download_root",
      filename,
    });
    if (shot?.path) {
      this._trackTraceArtifact(session, shot.path);
    }
    return shot?.path ?? null;
  }

  async maybeAttachErrorScreenshot(session, method, params) {
    if (!params?.tab_id || !session?.tabs?.has?.(String(params.tab_id))) {
      return null;
    }
    const rec = session.tabs.get(String(params.tab_id));
    if (!rec || rec.state !== "active" || rec.authPhase || (rec.ownership ?? "agent") !== "agent") {
      return null;
    }
    const safeMethod = String(method ?? "err").replace(/[^a-zA-Z0-9_-]/gu, "_");
    const filename = `traces/err-${this._now()}-${++this._traceShotSeq}-${safeMethod}.jpg`;
    const capture = this._captureScreenshotHook ?? ((s, opts) => this.capturePageScreenshot(s, opts));
    const shot = await capture(session, {
      tab_id: params.tab_id,
      format: "jpeg",
      quality: 0.65,
      max_width: 800,
      save_to: "download_root",
      filename,
    });
    if (shot?.path) {
      this._trackTraceArtifact(session, shot.path);
    }
    return shot?.path ?? null;
  }

  _trackTraceTask(sessionId, promise) {
    const key = String(sessionId ?? "");
    if (!key) {
      return promise;
    }
    let set = this._pendingTraceTasksBySession.get(key);
    if (!set) {
      set = new Set();
      this._pendingTraceTasksBySession.set(key, set);
    }
    const tracked = Promise.resolve(promise).finally(() => {
      set.delete(tracked);
      if (set.size === 0 && this._pendingTraceTasksBySession.get(key) === set) {
        this._pendingTraceTasksBySession.delete(key);
      }
    });
    set.add(tracked);
    return tracked;
  }

  async recordTraceAction(session, rawEvent) {
    if (!session || this._cancelledSessions.has(session.id) || this.registry.isTerminalSession(session)) {
      return null;
    }
    const clean = sanitizeTraceEvent(rawEvent);
    if (rawEvent?.before_screenshot) {
      clean.before_screenshot = String(rawEvent.before_screenshot);
    }
    if (rawEvent?.network_summary && typeof rawEvent.network_summary === "object") {
      clean.network_summary = {
        total: numberOrZero(rawEvent.network_summary.total ?? rawEvent.network_summary.total_requests),
        errors: numberOrZero(rawEvent.network_summary.errors ?? rawEvent.network_summary.failed_requests),
        in_flight: numberOrZero(rawEvent.network_summary.in_flight),
        captured_bodies: numberOrZero(rawEvent.network_summary.captured_bodies),
      };
    }
    // Append synchronously before any await so finalizeSessionTrace never misses the last action.
    if (!Array.isArray(session._traceLines)) {
      session._traceLines = [];
    }
    session._traceLines.push(JSON.stringify(clean));
    if (session._traceLines.length > MAX_TRACE_LINES) {
      session._traceLines.splice(0, session._traceLines.length - MAX_TRACE_LINES);
    }
    const writePromise = (async () => {
      const tracePath = await this.resolveConfinedArtifactPath(session, "traces/trace.jsonl", "traces/trace.jsonl");
      if (this._cancelledSessions.has(session.id) || this.registry.isTerminalSession(session)) {
        return tracePath;
      }
      session._tracePath = tracePath;
      const payload = new TextEncoder().encode(session._traceLines.join("\n") + "\n");
      await this.writer.write(tracePath, payload, { mode: 0o600 });
      return tracePath;
    })();
    return this._trackTraceTask(session.id, writePromise);
  }

  async finalizeSessionTrace(session) {
    if (!session?.trace) {
      return null;
    }
    const pending = this._pendingTraceTasksBySession.get(String(session.id ?? ""));
    if (pending?.size) {
      await Promise.allSettled(Array.from(pending));
    }
    if (session._tracePath) {
      await this.writer.flush(session._tracePath).catch(() => {});
    }
    const lines = Array.isArray(session._traceLines) ? session._traceLines : [];
    const artifacts = Array.isArray(session._traceArtifacts) ? session._traceArtifacts : [];
    if (!lines.length && !artifacts.length) {
      return null;
    }
    const downloadRoot = session.downloadRoot ||
      resolveBrandDownloadRoot(session.brandUuid) ||
      this.catalog?.getCachedBrand?.(session.brandUuid)?.downloadDir || "";
    const safeSessionId = String(session.id ?? "").replace(/[^a-zA-Z0-9_-]/gu, "");
    if (!downloadRoot || !safeSessionId) {
      return null;
    }
    const zipPath = resolveConfinedPath(downloadRoot, "traces", `${safeSessionId}.zip`);
    const entries = [];
    if (lines.length) {
      entries.push({ name: "trace.jsonl", data: lines.join("\n") + "\n" });
    }
    const seenNames = new Set(["trace.jsonl"]);
    for (const filePath of artifacts) {
      try {
        const stat = await IOUtils.stat(filePath);
        if (stat?.type !== "regular") {
          continue;
        }
        const leaf = typeof PathUtils?.filename === "function" ? PathUtils.filename(filePath) : filePath.split(/[\\/]/u).pop();
        if (!leaf) continue;
        const entryName = `screenshots/${leaf}`;
        if (seenNames.has(entryName)) continue;
        seenNames.add(entryName);
        entries.push({ name: entryName, filePath });
      } catch {}
    }
    if (!entries.length) {
      return null;
    }
    try {
      return await createZipArchive(zipPath, entries);
    } catch {
      return null;
    }
  }

  async runWithTrace(method, params, executeFn, { errorScreenshotHook = null } = {}) {
    const startedAt = this._now();
    const isSecretMethod = SECRET_METHODS.has(method) ||
      (method === "input.batch" && Array.isArray(params?.actions) &&
        params.actions.some(step => SECRET_BATCH_ACTIONS.has(String(step?.action ?? ""))));
    const errShotFn = errorScreenshotHook ?? ((s, m, p) => this.maybeAttachErrorScreenshot(s, m, p));
    const preSession = params?.session_id ? this.registry.getSession(params.session_id) : null;
    let beforeShot = null;
    if (preSession?.trace && !isSecretMethod && BEFORE_SHOT_METHODS.has(method) && params?.tab_id) {
      beforeShot = await this.captureBeforeActionScreenshot(preSession, method, params).catch(() => null);
    }

    let result;
    try {
      result = await executeFn();
    } catch (err) {
      const traceSession = params?.session_id ? this.registry.getSession(params.session_id) : null;
      if (traceSession && (traceSession.trace || traceSession.onErrorScreenshot)) {
        const errShot = method !== "page.screenshot" && !isSecretMethod
          ? await errShotFn(traceSession, method, params).catch(() => null)
          : null;
        if (errShot && err && typeof err === "object") {
          err.agentData = { ...(err.agentData ?? {}), error_screenshot: errShot };
        }
        if (traceSession.trace) {
          const rec = params?.tab_id ? traceSession.tabs.get(String(params.tab_id)) : null;
          this.recordTraceAction(traceSession, {
            method,
            tab_id: params?.tab_id ?? null,
            ref: params?.ref ?? null,
            url: rec?.browser?.currentURI?.spec ?? "",
            outcome: "error",
            error_code: err?.agentCode ?? "internal_error",
            detail: err?.message ?? String(err),
            ms: this._now() - startedAt,
            ...(beforeShot ? { before_screenshot: beforeShot } : {}),
            ...(errShot ? { error_screenshot: errShot } : {}),
            ...(rec?.network?.summary ? { network_summary: rec.network.summary() } : {}),
          }).catch(() => {});
        }
      }
      throw err;
    }

    const traceSession = params?.session_id ? this.registry.getSession(params.session_id) : null;
    if (traceSession && (traceSession.trace || traceSession.onErrorScreenshot)) {
      const failedOutcome = result && typeof result === "object" && typeof result.outcome === "string" &&
        !TRACE_OK_OUTCOMES.has(result.outcome);
      let errShot = null;
      if (failedOutcome && method !== "page.screenshot" && !isSecretMethod) {
        errShot = await errShotFn(traceSession, method, params).catch(() => null);
        if (errShot) {
          result.error_screenshot = errShot;
        }
      }
      if (traceSession.trace) {
        const rec = params?.tab_id ? traceSession.tabs.get(String(params.tab_id)) : null;
        this.recordTraceAction(traceSession, {
          method,
          tab_id: params?.tab_id ?? null,
          ref: params?.ref ?? null,
          url: rec?.browser?.currentURI?.spec ?? result?.url ?? "",
          outcome: result?.outcome ?? "ok",
          detail: failedOutcome ? (result?.detail ?? "") : "",
          ms: this._now() - startedAt,
          ...(beforeShot ? { before_screenshot: beforeShot } : {}),
          ...(errShot ? { error_screenshot: errShot } : {}),
          ...(method === "page.snapshot" && result?.compact_tree ? { snapshot_lines: result.compact_tree } : {}),
          ...(rec?.network?.summary ? { network_summary: rec.network.summary() } : {}),
        }).catch(() => {});
      }
    }
    return result;
  }

  cancelSessionWork(sessionId) {
    if (sessionId) {
      const sid = String(sessionId);
      this._cancelledSessions.add(sid);
      while (this._cancelledSessions.size > 512) {
        const oldest = this._cancelledSessions.values().next().value;
        if (!oldest) break;
        this._cancelledSessions.delete(oldest);
      }
    }
  }

  async shutdown() {
    for (const sid of this.registry.sessions.keys()) {
      this._cancelledSessions.add(String(sid));
    }
    if (this._downloadsList && this._downloadsView) {
      try {
        await this._downloadsList.removeView(this._downloadsView);
      } catch {}
      this._downloadsList = null;
      this._downloadsView = null;
    }
    if (this._pendingDownloadTasks.size) {
      await Promise.allSettled(Array.from(this._pendingDownloadTasks));
      this._pendingDownloadTasks.clear();
    }
    if (this._pendingTraceTasksBySession.size) {
      const allTraceTasks = [];
      for (const set of this._pendingTraceTasksBySession.values()) {
        allTraceTasks.push(...set);
      }
      await Promise.allSettled(allTraceTasks);
      this._pendingTraceTasksBySession.clear();
    }
    this._cancelledSessions.clear();
    await this.writer?.flush?.().catch(() => {});
  }
}
