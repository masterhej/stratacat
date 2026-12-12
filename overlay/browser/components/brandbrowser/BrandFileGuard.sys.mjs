import { FileUtils } from "resource://gre/modules/FileUtils.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import {
  detectCrossBrandFile,
  resolvePickerDirectory,
  toNativePath,
} from "resource:///modules/brandbrowser/core/BrandFileGuardLogic.mjs";

const PREPARE_TOPIC = "brandbrowser-prepare-filepicker";
const VALIDATE_TOPIC = "brandbrowser-validate-filepicker";
const BRAND_FILES_DIRECTORY = "brand-files";

function parsePickerData(data) {
  let text = String(data ?? "");
  let separator = text.indexOf(":");
  if (separator <= 0) {
    return null;
  }
  let userContextId = Number(text.slice(0, separator));
  let mode = text.slice(separator + 1).toLowerCase();
  if (!Number.isInteger(userContextId) || userContextId < 0 || !mode) {
    return null;
  }
  return { userContextId, mode: pickerMode(mode) };
}

function fileForPath(path) {
  return new FileUtils.File(
    toNativePath(path, { win32: Services.appinfo.OS === "WINNT" }),
  );
}

function ensureDirectorySync(path) {
  let file = fileForPath(path);
  if (file.exists()) {
    if (!file.isDirectory()) {
      throw new Error(`Brand file root exists but is not a directory: ${path}`);
    }
    return file;
  }
  let parentPath = PathUtils.parent(file.path);
  if (parentPath && parentPath != file.path) {
    ensureDirectorySync(parentPath);
  }
  file.create(Ci.nsIFile.DIRECTORY_TYPE, 0o700);
  return file;
}

function defaultUploadRoot(brand) {
  return PathUtils.join(
    PathUtils.profileDir,
    BRAND_FILES_DIRECTORY,
    brand.uuid,
    "upload_root",
  );
}

function defaultDownloadRoot(brand) {
  return PathUtils.join(
    PathUtils.profileDir,
    BRAND_FILES_DIRECTORY,
    brand.uuid,
    "download_root",
  );
}

function uploadRootForBrand(brand) {
  return brand.uploadDir || defaultUploadRoot(brand);
}

function downloadRootForBrand(brand) {
  return brand.downloadDir || defaultDownloadRoot(brand);
}

function brandForRootCreation(brandUuid) {
  if (typeof brandUuid == "object" && brandUuid) {
    return brandUuid;
  }
  const uuid = String(brandUuid ?? "");
  let cached = null;
  try {
    cached = typeof BrandCatalog != "undefined" &&
      typeof BrandCatalog.getCachedBrand == "function"
      ? BrandCatalog.getCachedBrand(uuid)
      : null;
  } catch (ex) {
    cached = null;
  }
  return cached ?? { uuid };
}

function assertBrandRootCreationAllowed(brand) {
  if (!brand?.uuid) {
    throw new Error("Cannot create brand file roots without a brand UUID");
  }
  if (
    typeof BrandCatalog != "undefined" &&
    typeof BrandCatalog.isDeletionPendingCached == "function" &&
    BrandCatalog.isDeletionPendingCached(brand.uuid)
  ) {
    throw new Error("Cannot create file roots for a deleted brand");
  }
}

async function brandDirectoryMode(path, file) {
  if (typeof IOUtils.stat == "function") {
    try {
      const stat = await IOUtils.stat(path);
      if (Number.isFinite(stat?.permissions)) {
        return stat.permissions & 0o777;
      }
    } catch (ex) {}
  }
  try {
    if (Number.isFinite(file.permissions)) {
      return file.permissions & 0o777;
    }
  } catch (ex) {}
  return null;
}

async function enforceBrandDirectoryPermissions(path, file) {
  if (Services.appinfo.OS === "WINNT") {
    return;
  }
  let mode = await brandDirectoryMode(path, file);
  if (mode === 0o700) {
    return;
  }
  if (mode !== null) {
    if (typeof IOUtils.setPermissions == "function") {
      await IOUtils.setPermissions(path, 0o700);
    } else {
      try {
        file.permissions = 0o700;
      } catch (ex) {}
    }
    mode = await brandDirectoryMode(path, file);
  }
  if (mode !== null && mode !== 0o700) {
    throw new Error(`Brand file root must be private (0700): ${path}`);
  }
}

async function ensurePrivateBrandDirectory(path, { enforcePrivate = true } = {}) {
  const preExisting = (() => {
    try {
      const f = fileForPath(path);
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
  const file = fileForPath(path);
  const missing = typeof file.exists == "function" && !file.exists();
  const symlink = typeof file.isSymlink == "function" && file.isSymlink();
  const directory = typeof file.isDirectory == "function" ? file.isDirectory() : true;
  if (missing || symlink || !directory) {
    throw new Error(`Invalid private brand file root: ${path}`);
  }
  if (enforcePrivate || !preExisting) {
    await enforceBrandDirectoryPermissions(path, file);
  }
  return path;
}

export async function ensureBrandUploadRoot(brandUuid) {
  const brand = brandForRootCreation(brandUuid);
  assertBrandRootCreationAllowed(brand);
  return ensurePrivateBrandDirectory(uploadRootForBrand(brand), {
    enforcePrivate: !brand.uploadDir,
  });
}

export async function ensureBrandDownloadRoot(brandUuid) {
  const brand = brandForRootCreation(brandUuid);
  assertBrandRootCreationAllowed(brand);
  return ensurePrivateBrandDirectory(downloadRootForBrand(brand), {
    enforcePrivate: !brand.downloadDir,
  });
}

export async function ensureBrandRoots(brandUuid) {
  const brand = brandForRootCreation(brandUuid);
  assertBrandRootCreationAllowed(brand);
  const [uploadRoot, downloadRoot] = await Promise.all([
    ensurePrivateBrandDirectory(uploadRootForBrand(brand), {
      enforcePrivate: !brand.uploadDir,
    }),
    ensurePrivateBrandDirectory(downloadRootForBrand(brand), {
      enforcePrivate: !brand.downloadDir,
    }),
  ]);
  return { uploadRoot, downloadRoot };
}

function pickerMode(mode) {
  return String(mode) === String(Ci.nsIFilePicker.modeSave) ||
    ["save", "download"].includes(mode)
    ? "download"
    : "upload";
}

export function resolveBrandUploadRoot(brandUuid) {
  const brand = typeof brandUuid == "object" && brandUuid
    ? brandUuid
    : BrandCatalog.getCachedBrand(String(brandUuid ?? ""));
  if (!brand || BrandCatalog.isDeletionPendingCached(brand.uuid)) {
    return null;
  }
  return uploadRootForBrand(brand);
}

export function resolveBrandDownloadRoot(brandUuid) {
  const brand = typeof brandUuid == "object" && brandUuid
    ? brandUuid
    : BrandCatalog.getCachedBrand(String(brandUuid ?? ""));
  if (!brand || BrandCatalog.isDeletionPendingCached(brand.uuid)) {
    return null;
  }
  return downloadRootForBrand(brand);
}

function coreBrand(brand) {
  return {
    uuid: brand.uuid,
    name: brand.name,
    uploadRoot: uploadRootForBrand(brand),
    downloadRoot: downloadRootForBrand(brand),
    lastDir: brand.uploadLastDir,
  };
}

function realpathAllowingMissingTail(path) {
  let file = fileForPath(path);
  const missing = [];
  while (file) {
    try {
      if (file.exists()) {
        file.normalize();
        for (const leaf of missing.reverse()) {
          file.append(leaf);
        }
        return file.path;
      }
    } catch (error) {
      if (error.result !== Cr.NS_ERROR_FILE_NOT_FOUND &&
          error.result !== Cr.NS_ERROR_FILE_TARGET_DOES_NOT_EXIST) {
        throw error;
      }
    }
    missing.push(file.leafName);
    file = file.parent;
  }
  return path;
}

function pathOptions() {
  return {
    brands: BrandCatalog.getCachedBrands().map(coreBrand),
    win32: Services.appinfo.OS === "WINNT",
    caseSensitive: !["WINNT", "Darwin"].includes(Services.appinfo.OS),
    realpathFn: realpathAllowingMissingTail,
    existsFn(path) {
      try {
        const file = fileForPath(path);
        return file.exists() && file.isDirectory();
      } catch (ex) {
        return false;
      }
    },
  };
}

function extractFilePicker(subject) {
  if (!subject) {
    return null;
  }
  if (subject.filePicker) {
    return subject.filePicker;
  }
  try {
    return subject.QueryInterface(Ci.nsIFilePicker);
  } catch (ex) {}
  try {
    return (
      subject.getPropertyAsInterface?.("filePicker", Ci.nsIFilePicker) ?? null
    );
  } catch (ex) {
    return null;
  }
}

function extractBag(subject) {
  if (!subject) {
    return null;
  }
  if (typeof subject.setPropertyAsBool == "function") {
    return subject;
  }
  if (subject.bag && typeof subject.bag.setPropertyAsBool == "function") {
    return subject.bag;
  }
  try {
    return subject.QueryInterface(Ci.nsIWritablePropertyBag2);
  } catch (ex) {
    return null;
  }
}

function selectedFilesFromPicker(filePicker) {
  let files = [];
  if (!filePicker) {
    return files;
  }
  let enumerator;
  try {
    enumerator = filePicker.files;
  } catch (ex) {
    // Only single-file modes can fall back to the file property.
    if (filePicker.mode === Ci.nsIFilePicker.modeOpenMultiple) {
      throw ex;
    }
  }
  while (enumerator?.hasMoreElements()) {
    files.push(enumerator.getNext().QueryInterface(Ci.nsIFile));
  }
  if (!files.length && filePicker.file) {
    files.push(filePicker.file);
  }
  return files;
}

export const BrandFileGuard = {
  _initialized: false,
  _uploadLastDirs: new Map(),

  init() {
    if (this._initialized) {
      return;
    }
    this._initialized = true;
    Services.obs.addObserver(this, PREPARE_TOPIC);
    Services.obs.addObserver(this, VALIDATE_TOPIC);
  },

  shutdown() {
    if (!this._initialized) {
      return;
    }
    this._initialized = false;
    Services.obs.removeObserver(this, PREPARE_TOPIC);
    Services.obs.removeObserver(this, VALIDATE_TOPIC);
  },

  QueryInterface: ChromeUtils.generateQI(["nsIObserver"]),

  observe(subject, topic, data) {
    try {
      if (topic == PREPARE_TOPIC) {
        this.prepareFilePicker(subject, data);
      } else if (topic == VALIDATE_TOPIC) {
        this.validateFilePicker(subject, data);
      }
    } catch (ex) {
      console.error(`BrandFileGuard: ${topic} failed`, ex);
      if (topic == VALIDATE_TOPIC) {
        this._markCancelled(extractBag(subject));
      }
    }
  },

  prepareFilePicker(subject, data) {
    let parsed = parsePickerData(data);
    if (!parsed) {
      return false;
    }
    let brand = BrandCatalog.getCachedBrandByContextId(parsed.userContextId);
    if (!brand || BrandCatalog.isDeletionPendingCached(parsed.userContextId)) {
      return false;
    }

    let uploadRoot = uploadRootForBrand(brand);
    let downloadRoot = downloadRootForBrand(brand);
    ensureDirectorySync(uploadRoot);
    ensureDirectorySync(downloadRoot);

    let filePicker = extractFilePicker(subject);
    if (!filePicker) {
      return false;
    }

    const current = coreBrand(brand);
    current.lastDir =
      parsed.mode === "upload"
        ? (this._uploadLastDirs.get(brand.uuid) ?? brand.uploadLastDir)
        : null;
    const path = resolvePickerDirectory(current, {
      ...pathOptions(),
      purpose: parsed.mode,
    });
    if (!path) {
      return false;
    }
    filePicker.displayDirectory = fileForPath(path);
    return true;
  },

  validateFilePicker(subject, data) {
    const bag = extractBag(subject);
    let parsed = parsePickerData(data);
    if (!parsed && bag) {
      parsed = {
        userContextId: bag.getPropertyAsUint32("userContextId"),
        mode: pickerMode(bag.getPropertyAsInt32("mode")),
      };
    }
    if (!parsed?.userContextId) {
      bag?.setPropertyAsBool("handled", true);
      return true;
    }
    const brand = BrandCatalog.getCachedBrandByContextId(parsed.userContextId);
    if (!brand || BrandCatalog.isDeletionPendingCached(parsed.userContextId)) {
      this._markCancelled(bag);
      return false;
    }
    const picker = extractFilePicker(subject);
    const files = picker
      ? selectedFilesFromPicker(picker)
      : bag
          .getPropertyAsAString("paths")
          .split("\n")
          .filter(Boolean)
          .map(fileForPath);
    if (!files.length) {
      this._markCancelled(bag);
      return false;
    }
    const options = pathOptions();
    for (const file of files) {
      const [collision] = detectCrossBrandFile(
        file.path,
        coreBrand(brand),
        options,
      );
      if (
        collision &&
        !this._confirmCrossBrandFile(file, brand, collision, parsed.mode)
      ) {
        this._markCancelled(bag);
        return false;
      }
    }
    if (parsed.mode.startsWith("upload")) {
      let parent = files[0].parent?.path;
      if (parent) {
        this._uploadLastDirs.set(brand.uuid, parent);
        BrandCatalog.setBrandFileLocations(brand.uuid, {
          uploadLastDir: parent,
        }).catch((ex) =>
          console.error(
            "BrandFileGuard: unable to persist upload_last_dir",
            ex,
          ),
        );
      }
    }

    bag?.setPropertyAsBool("handled", true);
    return true;
  },

  _confirmCrossBrandFile(file, brand, collision, mode) {
    let prompt = Services.prompt;
    let flags =
      Ci.nsIPromptService.STD_OK_CANCEL_BUTTONS |
      Ci.nsIPromptService.BUTTON_POS_1_DEFAULT;
    let otherName = collision.brandName ?? "another brand";
    let action = mode.startsWith("upload") ? "upload" : "use";
    let message =
      `The selected file belongs to ${otherName}. ` +
      `Do you want to ${action} it in ${brand.name}? ` +
      "Choosing Cancel keeps brand file storage isolated.";
    let checkValue = { value: false };
    try {
      let button = prompt.confirmEx(
        Services.wm.getMostRecentBrowserWindow(),
        "Cross-brand file access",
        message,
        flags,
        null,
        null,
        null,
        null,
        checkValue,
      );
      return button == 0;
    } catch (ex) {
      console.error(
        "BrandFileGuard: cross-brand confirmation failed closed",
        ex,
      );
      return false;
    }
  },

  _markCancelled(bag) {
    try {
      bag?.setPropertyAsBool("cancelled", true);
    } catch (ex) {
      console.error(
        "BrandFileGuard: unable to mark file picker as cancelled",
        ex,
      );
    }
  },

  getDownloadDirForContext(userContextId) {
    let numeric = Number(userContextId);
    let brand = BrandCatalog.getCachedBrandByContextId(numeric);
    if (!brand) {
      return null;
    }
    return BrandCatalog.isDeletionPendingCached(numeric)
      ? null
      : ensureDirectorySync(downloadRootForBrand(brand));
  },

  async setDownloadDirForContext(userContextId, file) {
    if (file != null && !file.path) {
      throw new Error("setDownloadDirForContext requires an nsIFile");
    }
    let numeric = Number(userContextId);
    const brand = BrandCatalog.getCachedBrandByContextId(numeric);
    if (!brand || BrandCatalog.isDeletionPendingCached(numeric)) {
      return false;
    }
    return BrandCatalog.setBrandFileLocations(brand.uuid, {
      downloadDir: file == null ? null : ensureDirectorySync(file.path).path,
    });
  },

  getLastDownloadDirectory(id) {
    return this.getDownloadDirForContext(id);
  },
  setLastDownloadDirectory(id, file) {
    return this.setDownloadDirForContext(id, file).catch(console.error);
  },
};
