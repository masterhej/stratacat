import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { FileUtils } from "resource://gre/modules/FileUtils.sys.mjs";
import { Subprocess } from "resource://gre/modules/Subprocess.sys.mjs";

const INTERCEPT_TOPIC = "brandbrowser-intercept-filepicker";
const LEGACY_PICKER_TOPIC = "file-input-picker-opening";
const GRANT_TTL_MS = 15000;
const RETURN_OK = 0;
const RETURN_CANCEL = 1;


function numberOrZero(value) {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

function safeString(value) {
  return String(value ?? "");
}

function normalizeOrigin(value) {
  return safeString(value);
}

function principalOriginMatches(inputOrigin, inputUserContextId, grantOrigin) {
  const actual = normalizeOrigin(inputOrigin);
  const expected = normalizeOrigin(grantOrigin);
  if (!actual || !expected) {
    return false;
  }
  if (actual === expected) {
    return true;
  }
  // FilePickerParent::RecvOpen supplies principal->GetOriginNoSuffix() plus
  // userContextId separately, whereas WindowGlobal/Document principals use
  // full .origin (including ^userContextId=N and optional partitionKey).
  if (actual.includes("^")) {
    return false;
  }
  const [expectedNoSuffix, expectedSuffix = ""] = expected.split("^");
  if (actual !== expectedNoSuffix) {
    return false;
  }
  const ucidMatch = /(?:^|&)userContextId=(\d+)(?:&|$)/u.exec(expectedSuffix);
  if (ucidMatch) {
    return numberOrZero(inputUserContextId) === Number(ucidMatch[1]);
  }
  return numberOrZero(inputUserContextId) === 0;
}

function cloneFile(file) {
  try {
    return file.clone();
  } catch (ex) {
    return file;
  }
}

export function makeChooserGrantKey({
  jobOwnerId = 0,
  leaseEpoch = 0,
  browsingContextId = 0,
  innerWindowId = 0,
  principalOrigin = "",
  actionId = "",
} = {}) {
  return [
    numberOrZero(jobOwnerId),
    numberOrZero(leaseEpoch),
    numberOrZero(browsingContextId),
    numberOrZero(innerWindowId),
    normalizeOrigin(principalOrigin),
    safeString(actionId),
  ].join("\u0000");
}

function bagGet(subject, name, fallback = undefined) {
  if (!subject) {
    return fallback;
  }
  try {
    switch (name) {
      case "userContextId":
        return subject.getPropertyAsUint32(name);
      case "agentJobOwnerId":
      case "innerWindowId":
      case "browsingContextId":
      case "leaseEpoch":
        if (typeof subject.getPropertyAsUint64 == "function") {
          return subject.getPropertyAsUint64(name);
        }
        break;
      case "mode":
        return subject.getPropertyAsInt32(name);
      case "title":
      case "paths":
        return subject.getPropertyAsAString(name);
      case "principalOrigin":
        return subject.getPropertyAsACString(name);
    }
  } catch (ex) {}
  try {
    if (typeof subject.getProperty == "function") {
      const value = subject.getProperty(name);
      if (value !== undefined) {
        return value;
      }
    }
  } catch (ex) {}
  try {
    return subject[name] ?? fallback;
  } catch (ex) {
    return fallback;
  }
}

function bagSet(subject, name, value) {
  if (!subject) {
    return;
  }
  try {
    if (typeof value == "boolean" && typeof subject.setPropertyAsBool == "function") {
      subject.setPropertyAsBool(name, value);
      return;
    }
    if (typeof value == "number" && typeof subject.setPropertyAsInt32 == "function") {
      subject.setPropertyAsInt32(name, value);
      return;
    }
    if (typeof value == "string" && typeof subject.setPropertyAsAString == "function") {
      subject.setPropertyAsAString(name, value);
      return;
    }
  } catch (ex) {}
  try {
    if (typeof subject.setProperty == "function") {
      subject.setProperty(name, value);
      return;
    }
  } catch (ex) {}
  try {
    subject[name] = value;
  } catch (ex) {}
}

function extractBrowsingContext(subject) {
  try {
    const supports = bagGet(subject, "browsingContext", null);
    return supports?.browsingContext ?? supports ?? null;
  } catch (ex) {
    return null;
  }
}

function inputBrowsingContext(input) {
  try {
    return input?.ownerDocument?.browsingContext ?? input?.ownerDocument?.defaultView?.browsingContext ?? null;
  } catch (ex) {
    return null;
  }
}

function topAgentJobOwnerId(browsingContext) {
  try {
    return numberOrZero(browsingContext?.top?.agentJobOwnerId ?? browsingContext?.agentJobOwnerId);
  } catch (ex) {
    return 0;
  }
}

async function readStreamFully(stream) {
  let output = "";
  if (!stream) {
    return output;
  }
  while (true) {
    const chunk = await stream.readString();
    if (!chunk) {
      break;
    }
    output += chunk;
    if (output.length > 1024 * 1024) {
      throw new Error("stratacat-agent produced too much output");
    }
  }
  return output;
}

function parseStageOutput(output, fallbackPath) {
  const text = output.trim();
  if (!text) {
    throw new Error("stratacat-agent stage-file produced no result");
  }
  const lastLine = text.split(/\r?\n/u).filter(Boolean).at(-1);
  try {
    const parsed = JSON.parse(lastLine);
    if (parsed && typeof parsed == "object") {
      return parsed;
    }
  } catch (ex) {}
  return { path: lastLine || fallbackPath };
}

const STAGE_ERROR_CODES = [
  "upload_root_missing",
  "path_outside_root",
  "symlink_rejected",
  "not_found",
  "too_large",
  "stage_failed",
];

function explicitStageErrorCode(stderr) {
  for (const code of STAGE_ERROR_CODES) {
    const pattern = new RegExp(
      `(?:^|[^a-z0-9])${code.replaceAll("_", "[_ -]?")}(?:$|[^a-z0-9])`,
      "i",
    );
    if (pattern.test(stderr)) {
      return code;
    }
  }
  return null;
}

function parseStructuredStageError(stderr) {
  const lines = safeString(stderr).trim().split(/\r?\n/u).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith("{") || !line.endsWith("}")) {
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && typeof parsed.code === "string" && STAGE_ERROR_CODES.includes(parsed.code)) {
        return {
          code: parsed.code,
          message: typeof parsed.message === "string" ? parsed.message.trim() : "",
          path: typeof parsed.path === "string" ? parsed.path : undefined,
        };
      }
    } catch {}
  }
  return null;
}

export function classifyStageFileError(exitCode, stderr, uploadRoot) {
  const errorText = safeString(stderr);
  const structured = parseStructuredStageError(errorText);
  const detail = structured?.message || errorText.trim();
  const lower = detail.toLowerCase();
  const uploadRootItself = /upload[_ -]?root(?:["']?\s*(?::|$)|\s+(?:is\s+)?(?:missing|inaccessible|not|does|permission))/u.test(lower);
  let agentCode = structured?.code ?? explicitStageErrorCode(lower);
  if (!agentCode) {
    if (/symlink|symbolic link/u.test(lower)) {
      agentCode = "symlink_rejected";
    } else if (
      /parent traversal|invalid cross-device link|\bexdev\b/u.test(lower) ||
      (/outside|escapes?|not within|not inside|beneath/u.test(lower) && /root|upload/u.test(lower))
    ) {
      agentCode = "path_outside_root";
    } else if (
      uploadRootItself &&
      /missing|inaccessible|not accessible|not available|not a directory|permission denied|no such file|not found|does not exist/u.test(lower)
    ) {
      agentCode = "upload_root_missing";
    } else if (
      /too large|exceeds? .*?(?:size|byte|limit|cap)|max(?:imum)?[_ -]?bytes|size[_ -]?(?:cap|limit)/u.test(lower)
    ) {
      agentCode = "too_large";
    } else if (/not found|no such file|does not exist|enoent/u.test(lower)) {
      agentCode = "not_found";
    } else {
      agentCode = "stage_failed";
    }
  }
  const base = exitCode === undefined
    ? "stratacat-agent stage-file failed"
    : `stratacat-agent stage-file exited with ${exitCode}`;
  return {
    agentCode,
    message: detail ? `${base}: ${detail}` : base,
    data: { upload_root: uploadRoot, stderr: errorText },
  };
}

function makeStageError(exitCode, stderr, uploadRoot) {
  const classified = classifyStageFileError(exitCode, stderr, uploadRoot);
  const error = new Error(classified.message);
  error.agentCode = classified.agentCode;
  error.agentData = classified.data;
  return error;
}

async function uploadDirectoryMode(path, directory) {
  if (typeof IOUtils.stat == "function") {
    try {
      const stat = await IOUtils.stat(path);
      if (Number.isFinite(stat?.permissions)) {
        return stat.permissions & 0o777;
      }
    } catch (ex) {}
  }
  try {
    if (Number.isFinite(directory.permissions)) {
      return directory.permissions & 0o777;
    }
  } catch (ex) {}
  return null;
}

function isProfileManagedBrandRoot(path) {
  try {
    const profileDir = PathUtils.profileDir;
    if (!profileDir || !path) {
      return true;
    }
    const base = PathUtils.join(profileDir, "brand-files");
    const normBase = String(base).replace(/\\+/g, "/").replace(/\/+$/u, "");
    const normPath = String(path).replace(/\\+/g, "/").replace(/\/+$/u, "");
    return normPath === normBase || normPath.startsWith(normBase + "/");
  } catch {
    return true;
  }
}

async function ensurePrivateUploadRoot(path) {
  const preExisting = (() => {
    try {
      const f = new FileUtils.File(path);
      return typeof f.exists == "function" && f.exists();
    } catch {
      return false;
    }
  })();
  await IOUtils.makeDirectory(path, {
    createAncestors: true,
    ignoreExisting: true,
    permissions: 0o700,
  });
  const directory = new FileUtils.File(path);
  const missing = typeof directory.exists == "function" && !directory.exists();
  const symlink = typeof directory.isSymlink == "function" && directory.isSymlink();
  const isDirectory = typeof directory.isDirectory == "function" ? directory.isDirectory() : true;
  if (missing || symlink || !isDirectory) {
    throw new Error(`Invalid brand upload_root: ${path}`);
  }
  if (Services.appinfo.OS === "WINNT") {
    return path;
  }
  if (preExisting && !isProfileManagedBrandRoot(path)) {
    return path;
  }
  let mode = await uploadDirectoryMode(path, directory);
  if (mode !== 0o700 && mode !== null) {
    if (typeof IOUtils.setPermissions == "function") {
      await IOUtils.setPermissions(path, 0o700);
    } else {
      try {
        directory.permissions = 0o700;
      } catch (ex) {}
    }
    mode = await uploadDirectoryMode(path, directory);
  }
  if (mode !== null && mode !== 0o700) {
    throw new Error(`Brand upload_root must be private (0700): ${path}`);
  }
  return path;
}

function makeUploadRootError(uploadRoot, cause) {
  const detail = safeString(cause?.message ?? cause);
  const error = new Error(
    `Brand upload_root is missing or inaccessible: ${uploadRoot}${detail ? `: ${detail}` : ""}`,
  );
  error.agentCode = "upload_root_missing";
  error.agentData = { upload_root: uploadRoot, stderr: detail };
  return error;
}

function greBinaryFile(leafName) {
  const binary = cloneFile(Services.dirsvc.get("GreBinD", Ci.nsIFile));
  binary.append(leafName);
  return binary;
}

function resolveAgentBinary() {
  const windows = Services.appinfo.OS === "WINNT";
  const primary = greBinaryFile(windows ? "stratacat-agent.exe" : "stratacat-agent");
  if (primary.exists()) {
    return primary;
  }
  const legacy = greBinaryFile(windows ? "brandbrowser-agent.exe" : "brandbrowser-agent");
  return legacy.exists() ? legacy : primary;
}

export const BrandAgentFileBroker = {
  _initialized: false,
  _initPromise: null,
  _grants: new Map(),
  _stagingDirs: new Map(),
  _leaseValidator: null,
  grantTtlMs: GRANT_TTL_MS,

  get stagingRoot() {
    return PathUtils.join(PathUtils.profileDir, "brand-agent-staging");
  },

  init() {
    if (this._initialized) {
      return Promise.resolve();
    }
    return (this._initPromise ??= this._init().finally(() => {
      this._initPromise = null;
    }));
  },

  async _init() {
    const root = this.stagingRoot;
    await IOUtils.makeDirectory(root, { permissions: 0o700 });
    const directory = new FileUtils.File(root);
    if (directory.isSymlink() || !directory.isDirectory() ||
        (Services.appinfo.OS !== "WINNT" && (directory.permissions & 0o777) !== 0o700)) {
      throw new Error("Invalid private staging root");
    }
    for (const path of await IOUtils.getChildren(root)) {
      const name = PathUtils.filename(path);
      const child = new FileUtils.File(path);
      if (name.startsWith("agent-stage-") && child.exists() && !child.isSymlink() && child.isDirectory()) {
        this._stagingDirs.set(path, { path });
        await this.cleanupSession(path).catch(console.error);
      }
    }
    this._initialized = true;
    Services.obs.addObserver(this, INTERCEPT_TOPIC);
    Services.obs.addObserver(this, LEGACY_PICKER_TOPIC);
  },

  async shutdown() {
    if (this._initPromise) {
      await this._initPromise;
    }
    if (!this._initialized) {
      return;
    }
    this._initialized = false;
    Services.obs.removeObserver(this, INTERCEPT_TOPIC);
    Services.obs.removeObserver(this, LEGACY_PICKER_TOPIC);
    this.cancelChooserGrants();
    await Promise.all([...this._stagingDirs.keys()].map(id => this.cleanupSession(id).catch(console.error)));
  },

  QueryInterface: ChromeUtils.generateQI(["nsIObserver"]),

  setLeaseValidator(validator) {
    this._leaseValidator = typeof validator == "function" ? validator : null;
  },

  agentBinaryFile() {
    const override = Services.env.get("STRATACAT_AGENT_BIN") ||
      Services.env.get("BRANDBROWSER_AGENT_BIN");
    if (override) {
      return new FileUtils.File(override);
    }
    return resolveAgentBinary();
  },

  async ensureSessionStaging(session) {
    if (!session?.uploadRoot || !session?.id) {
      throw new Error("Cannot stage files without a session upload root");
    }
    const key = session.id;
    const existing = this._stagingDirs.get(key);
    if (existing) {
      return existing.path;
    }
    // Keep validated copies outside the candidate tree. A user-writable
    // upload root must never control the destination or recursive cleanup.
    const path = await IOUtils.createUniqueDirectory(this.stagingRoot, "agent-stage-", 0o700);
    const entry = { path, uploadRoot: session.uploadRoot };
    this._stagingDirs.set(key, entry);
    return path;
  },

  async stageFile(session, candidatePath, remainingBytes = 256 * 1024 * 1024) {
    const binary = this.agentBinaryFile();
    if (!binary.exists() || !binary.isFile()) {
      throw new Error(`Missing stratacat-agent binary: ${binary.path}`);
    }
    if (typeof candidatePath != "string" || !candidatePath) {
      throw new Error("file.stage requires a path");
    }
    const sessionDir = await this.ensureSessionStaging(session);
    try {
      await ensurePrivateUploadRoot(session.uploadRoot);
    } catch (ex) {
      throw makeUploadRootError(session.uploadRoot, ex);
    }
    const stagingDir = await IOUtils.createUniqueDirectory(sessionDir, "asset-", 0o700);
    let timeout = null;
    let proc;
    try {
      const directory = new FileUtils.File(stagingDir);
      directory.normalize();
      proc = await Subprocess.call({
        command: binary.path,
        arguments: [
          "stage-file",
          "--max-bytes",
          String(Math.min(256 * 1024 * 1024, remainingBytes)),
          "--root",
          session.uploadRoot,
          "--path",
          candidatePath,
          "--dest",
          directory.path,
        ],
        environmentAppend: true,
        stderr: "pipe",
      });
      const timeoutPromise = new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Timed out staging file")), 15000);
      });
      const [output, errorOutput, waitResult] = await Promise.race([
        Promise.all([
          readStreamFully(proc.stdout),
          readStreamFully(proc.stderr),
          proc.wait(),
        ]),
        timeoutPromise,
      ]);
      const exitCode = typeof waitResult == "object" ? waitResult.exitCode : waitResult;
      if (exitCode !== 0 && exitCode !== undefined) {
        throw makeStageError(exitCode, errorOutput, session.uploadRoot);
      }
      const staged = parseStageOutput(output, candidatePath);
      const stagedPath = staged.staged_path ?? staged.stagedPath ?? staged.path;
      if (!this._validateStagedPaths([stagedPath], directory.path)) {
        throw new Error("Staged file escaped its private staging directory");
      }
      const file = new FileUtils.File(stagedPath);
      const canonical = file.clone();
      canonical.normalize();
      if (!file.isFile() || file.isSymlink() || canonical.path !== stagedPath ||
          (Services.appinfo.OS !== "WINNT" && (file.permissions & 0o777) !== 0o600)) {
        throw new Error("Invalid staged file");
      }
      return {
        asset_id: safeString(staged.asset_id ?? staged.assetId ?? Services.uuid.generateUUID().toString().replace(/[{}]/g, "")),
        name: PathUtils.filename(stagedPath),
        size: file.fileSize,
        sha256: staged.sha256 || await IOUtils.computeHexDigest(stagedPath, "sha256"),
        path: stagedPath,
        staged_path: stagedPath,
        stagingDir,
      };
    } catch (ex) {
      try {
        await proc?.kill();
        await proc?.wait();
      } catch (killError) {}
      try {
        await this.removeAsset(session.id, { stagingDir });
      } catch (cleanupError) {
        console.error("Failed to remove partially staged asset", cleanupError);
      }
      throw ex;
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  },

  makeActionId() {
    return Services.uuid.generateUUID().toString().replace(/[{}]/g, "").toLowerCase();
  },

  armChooserGrant({
    jobOwnerId,
    leaseEpoch,
    browsingContextId,
    innerWindowId,
    principalOrigin,
    userContextId,
    paths,
    actionId = this.makeActionId(),
    ttlMs = this.grantTtlMs,
  }) {
    const key = makeChooserGrantKey({
      jobOwnerId,
      leaseEpoch,
      browsingContextId,
      innerWindowId,
      principalOrigin,
      actionId,
    });
    const grant = {
      key,
      jobOwnerId: numberOrZero(jobOwnerId),
      leaseEpoch: numberOrZero(leaseEpoch),
      browsingContextId: numberOrZero(browsingContextId),
      innerWindowId: numberOrZero(innerWindowId),
      principalOrigin: normalizeOrigin(principalOrigin),
      actionId,
      userContextId,
      paths: Array.from(paths ?? [], safeString).filter(Boolean),
      expiresAt: Date.now() + Math.min(GRANT_TTL_MS, Math.max(1, Number(ttlMs) || GRANT_TTL_MS)),
    };
    if (![jobOwnerId, leaseEpoch, browsingContextId, innerWindowId].every(
      id => Number.isSafeInteger(id) && id > 0
    ) || !principalOrigin || !actionId || !this._validateStagedPaths(paths)) {
      throw new Error("Incomplete agent chooser grant");
    }
    this.cancelChooserGrants(jobOwnerId, leaseEpoch);
    const consumed = new Promise(resolve => {
      const timeout = setTimeout(() => this._finishGrant(grant, false), grant.expiresAt - Date.now());
      grant.finish = accepted => {
        clearTimeout(timeout);
        resolve(accepted);
      };
    });
    this._grants.set(key, grant);
    return { actionId, key, expiresAt: grant.expiresAt, consumed };
  },

  _finishGrant(grant, accepted) {
    this._grants.delete(grant.key);
    grant.finish(accepted);
  },

  cancelChooserGrants(jobOwnerId = 0, leaseEpoch = null) {
    for (const grant of this._grants.values()) {
      if ((!jobOwnerId || grant.jobOwnerId === jobOwnerId) &&
          (leaseEpoch === null || grant.leaseEpoch === leaseEpoch)) {
        this._finishGrant(grant, false);
      }
    }
  },

  _consumeGrant(input) {
    // The native bag carries the window identity. The serialized upload
    // action supplies the remaining fields when native callers omit them.
    for (const grant of this._grants.values()) {
      if (grant.jobOwnerId !== input.jobOwnerId) {
        continue;
      }
      const accepted = grant.pickerOpened === true && grant.expiresAt > Date.now() &&
        this._leaseValidator?.(grant.jobOwnerId, grant.leaseEpoch) === true &&
        input.browsingContextId === grant.browsingContextId &&
        input.innerWindowId === grant.innerWindowId &&
        (grant.userContextId === undefined || input.userContextId === grant.userContextId) &&
        principalOriginMatches(input.principalOrigin, input.userContextId, grant.principalOrigin) &&
        (input.actionId == null || input.actionId === grant.actionId) &&
        (input.leaseEpoch == null || input.leaseEpoch === grant.leaseEpoch) &&
        (input.mode === Ci.nsIFilePicker.modeOpenMultiple || grant.paths.length === 1);
      this._finishGrant(grant, accepted);
      return accepted ? grant : null;
    }
    return null;
  },

  _complete(subject, accepted, paths = []) {
    bagSet(subject, "intercepted", true);
    bagSet(subject, "result", accepted ? RETURN_OK : RETURN_CANCEL);
    bagSet(subject, "paths", accepted ? paths.join("\n") : "");
    return !accepted;
  },

  _validateMode(mode) {
    const numeric = numberOrZero(mode);
    return numeric === Ci.nsIFilePicker.modeOpen || numeric === Ci.nsIFilePicker.modeOpenMultiple;
  },

  _validateStagedPaths(paths, sessionRoot = "") {
    if (!Array.isArray(paths) || !paths.length) {
      return false;
    }
    const windows = Services.appinfo.OS === "WINNT";
    return paths.every((path) => {
      if (typeof path != "string" || !(windows ? PathUtils.isAbsolute(path) : path.startsWith("/"))) {
        return false;
      }
      if (sessionRoot && !path.startsWith(sessionRoot + (windows ? "\\" : "/"))) {
        return false;
      }
      return !/[\r\n\0]/u.test(path);
    });
  },

  handleFilePickerInterception(subject) {
    const browsingContext = extractBrowsingContext(subject);
    const jobOwnerId = numberOrZero(
      bagGet(subject, "agentJobOwnerId", topAgentJobOwnerId(browsingContext)),
    );
    const liveOwner = topAgentJobOwnerId(browsingContext);
    if (browsingContext && liveOwner !== jobOwnerId) {
      this.cancelChooserGrants(liveOwner || jobOwnerId);
      return this._complete(subject, false);
    }
    if (!jobOwnerId) {
      return false;
    }
    const mode = numberOrZero(bagGet(subject, "mode", -1));
    if (!this._validateMode(mode)) {
      this.cancelChooserGrants(jobOwnerId);
      return this._complete(subject, false);
    }
    const input = {
      jobOwnerId,
      mode,
      userContextId: bagGet(subject, "userContextId", null),
      leaseEpoch: bagGet(subject, "leaseEpoch", null),
      browsingContextId: numberOrZero(
        bagGet(subject, "browsingContextId", browsingContext?.id),
      ),
      innerWindowId: numberOrZero(bagGet(subject, "innerWindowId", 0)),
      principalOrigin: normalizeOrigin(bagGet(subject, "principalOrigin", "")),
      actionId: bagGet(subject, "actionId", null),
    };
    const grant = this._consumeGrant(input);
    if (!grant) {
      return this._complete(subject, false);
    }
    if (!this._validateStagedPaths(grant.paths)) {
      return this._complete(subject, false);
    }
    return this._complete(subject, true, grant.paths);
  },

  notePickerOpening(identity) {
    const grant = this._grants.get(makeChooserGrantKey(identity));
    if (grant && grant.expiresAt > Date.now() && this._leaseValidator?.(grant.jobOwnerId, grant.leaseEpoch)) {
      grant.pickerOpened = true;
    }
  },

  handleLegacyPickerOpening(inputElement) {
    const browsingContext = inputBrowsingContext(inputElement);
    const jobOwnerId = topAgentJobOwnerId(browsingContext);
    if (!jobOwnerId) {
      return false;
    }
    const document = inputElement.ownerDocument;
    for (const grant of this._grants.values()) {
      if (grant.jobOwnerId === jobOwnerId &&
          (browsingContext.id !== grant.browsingContextId ||
           document?.defaultView?.windowGlobalChild?.innerWindowId !== grant.innerWindowId ||
           document?.nodePrincipal?.origin !== grant.principalOrigin)) {
        this._finishGrant(grant, false);
      }
    }
    return true;
  },

  observe(subject, topic) {
    try {
      if (topic == INTERCEPT_TOPIC) {
        this.handleFilePickerInterception(subject.QueryInterface(Ci.nsIWritablePropertyBag2));
      } else if (topic == LEGACY_PICKER_TOPIC) {
        this.handleLegacyPickerOpening(subject);
      }
    } catch (ex) {
      console.error(`BrandAgentFileBroker: ${topic} failed closed`, ex);
      if (topic == INTERCEPT_TOPIC) {
        this._complete(subject, false);
      }
    }
  },

  _checkStagingParent(path, parent) {
    if (!path || [".", ".."].includes(PathUtils.filename(path)) || PathUtils.parent(path) !== parent) {
      throw new Error("Invalid staging directory for cleanup");
    }
    const file = new FileUtils.File(path);
    if (!file.exists()) {
      return false;
    }
    const directory = new FileUtils.File(parent);
    if (!directory.exists() || directory.isSymlink() || !directory.isDirectory() ||
        file.isSymlink() || !file.isDirectory()) {
      throw new Error("Invalid staging directory for cleanup");
    }
    return true;
  },

  async removeAsset(sessionId, asset) {
    const entry = this._stagingDirs.get(sessionId);
    if (this._checkStagingParent(entry?.path, this.stagingRoot) &&
        this._checkStagingParent(asset.stagingDir, entry.path)) {
      await IOUtils.remove(asset.stagingDir, { recursive: true });
    }
  },

  async cleanupSession(sessionId) {
    const entry = this._stagingDirs.get(sessionId);
    if (entry) {
      if (this._checkStagingParent(entry.path, this.stagingRoot)) {
        await IOUtils.remove(entry.path, { recursive: true });
      }
      this._stagingDirs.delete(sessionId);
    }
  },
};
