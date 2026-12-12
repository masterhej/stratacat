import { Sqlite } from "resource://gre/modules/Sqlite.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import {
  ACTIVITY_DDL,
  ACTIVITY_MIGRATION_0_TO_1,
} from "resource:///modules/brandbrowser/core/BrandSchema.mjs";
import {
  inspectUrl,
  sanitizeUrl,
} from "resource:///modules/brandbrowser/core/BrandUrlSanitizer.mjs";

const lazy = {};
if (
  typeof ChromeUtils !== "undefined" &&
  typeof ChromeUtils.defineESModuleGetters === "function"
) {
  ChromeUtils.defineESModuleGetters(lazy, {
    Downloads: "resource://gre/modules/Downloads.sys.mjs",
  });
}

export const MAX_OPEN_ACTIVITY_DATABASES = 4;

const ACTIVITY_DIRECTORY = "activity";
const VISIT_DEDUP_WINDOW_MS = 5000;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let textEncoder = null;

function execCached(db, sql, params) {
  return typeof db.executeCached === "function"
    ? db.executeCached(sql, params)
    : db.execute(sql, params);
}

function rowValue(row, name) {
  try {
    return row.getResultByName(name);
  } catch (ex) {
    return undefined;
  }
}

function assertBrandUuid(uuid) {
  if (!UUID_PATTERN.test(String(uuid ?? ""))) {
    throw new Error(`Invalid brand uuid: ${uuid}`);
  }
}

function normalizeLimit(limit, fallback = 100) {
  let numeric = Number(limit ?? fallback);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return fallback;
  }
  return Math.min(1000, Math.floor(numeric));
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (match) => `\\${match}`);
}

function prePathFor(url) {
  try {
    let parsed = new URL(url);
    return parsed.origin;
  } catch (ex) {
    try {
      return Services.io.newURI(url).prePath;
    } catch (uriError) {
      return "";
    }
  }
}

function urlHash(url) {
  const hash = Cc["@mozilla.org/security/hash;1"].createInstance(
    Ci.nsICryptoHash,
  );
  const bytes = (textEncoder ??= new TextEncoder()).encode(url);
  hash.init(Ci.nsICryptoHash.SHA256);
  hash.update(bytes, bytes.length);
  return Array.from(hash.finish(false), (c) =>
    c.charCodeAt(0).toString(16).padStart(2, "0"),
  ).join("");
}

function rowToHistory(row) {
  const url = rowValue(row, "sanitized_url");
  const time = rowValue(row, "visited_at");
  return {
    url,
    title: rowValue(row, "title"),
    time,
    timestamp: time,
    prePath: prePathFor(url),
    restorable: !!rowValue(row, "restorable"),
  };
}

export function resolveDownloadUserContextId(download) {
  const source = download?.source;
  const candidates = [
    source?.userContextId,
    source?.browsingContext?.originAttributes?.userContextId,
    source?.originAttributes?.userContextId,
    source?.loadInfo?.originAttributes?.userContextId,
    download?.browsingContext?.originAttributes?.userContextId,
    download?.loadInfo?.originAttributes?.userContextId,
  ];
  for (const value of candidates) {
    if (typeof value !== "number" && typeof value !== "string") {
      continue;
    }
    const id = Number(value);
    if (Number.isSafeInteger(id) && id > 0) {
      return id;
    }
  }
  return null;
}

export const BrandActivityStore = {
  _initPromise: null,
  _pool: new Map(),
  _lastVisits: new WeakMap(),
  _queue: Promise.resolve(),
  _attachedWindows: new WeakSet(),
  _downloadList: null,
  _downloadView: null,
  _downloadInitPromise: null,
  _recordedDownloads: new WeakSet(),

  async init() {
    if (!this._initPromise) {
      this._initPromise = this._init();
    }
    return this._initPromise;
  },

  async _init() {
    await BrandCatalog.init();
    this._attachExistingWindows();
    Services.obs.addObserver(this, "domwindowopened");
    this._downloadInitPromise = this._startDownloadObservation().catch((ex) =>
      console.error("BrandActivityStore: download observation failed", ex),
    );
  },

  QueryInterface: ChromeUtils.generateQI(["nsIObserver"]),

  observe(subject) {
    let window = subject;
    try {
      window = subject?.QueryInterface?.(Ci.nsIDOMWindow) ?? subject;
    } catch (ex) {
      window = subject;
    }
    if (!window?.document) {
      return;
    }
    if (window.gBrowser) {
      this.attachWindow(window);
      return;
    }
    window.addEventListener(
      "load",
      () => {
        if (window.gBrowser) {
          this.attachWindow(window);
        }
      },
      { once: true },
    );
  },

  _attachExistingWindows() {
    for (let window of Services.wm.getEnumerator("navigator:browser")) {
      this.attachWindow(window);
    }
  },

  attachWindow(window) {
    if (!window?.gBrowser || this._attachedWindows.has(window)) {
      return;
    }
    this._attachedWindows.add(window);
    window.gBrowser.addTabsProgressListener(this._tabsProgressListener);
  },

  detachWindow(window) {
    if (!window?.gBrowser || !this._attachedWindows.has(window)) {
      return;
    }
    this._attachedWindows.delete(window);
    try {
      window.gBrowser.removeTabsProgressListener(this._tabsProgressListener);
    } catch (ex) {
      // The tabbrowser may already have been torn down.
    }
  },

  _tabsProgressListener: {
    QueryInterface: ChromeUtils.generateQI([
      "nsIWebProgressListener",
      "nsISupportsWeakReference",
    ]),

    onLocationChange(browser, webProgress, request, location, flags) {
      if (
        !webProgress?.isTopLevel ||
        !location ||
        !browser ||
        browser.browsingContext?.originAttributes.privateBrowsingId ||
        flags & Ci.nsIWebProgressListener.LOCATION_CHANGE_ERROR_PAGE
      ) {
        return;
      }
      let browsingContext =
        browser.browsingContext ?? webProgress?.browsingContext;
      let userContextId = Number(
        browsingContext?.originAttributes?.userContextId ??
          browser.userContextId ??
          browser.getAttribute?.("usercontextid") ??
          0,
      );
      if (!userContextId) {
        return;
      }
      BrandActivityStore.recordCommittedNavigation({
        userContextId,
        url: location.spec,
        method:
          request instanceof Ci.nsIHttpChannel ? request.requestMethod : "GET",
        title: browser.contentTitle ?? "",
        time: Date.now(),
      }).catch((ex) =>
        console.error("BrandActivityStore: failed to record navigation", ex),
      );
    },
  },

  async _startDownloadObservation() {
    this._downloadView = {
      onDownloadAdded: (download) =>
        this._maybeRecordCompletedDownload(download),
      onDownloadChanged: (download) =>
        this._maybeRecordCompletedDownload(download),
    };
    const downloadsApi = lazy.Downloads ?? (typeof Downloads !== "undefined" ? Downloads : null);
    if (!downloadsApi) {
      return;
    }
    this._downloadList = await downloadsApi.getList(downloadsApi.ALL);
    await Promise.resolve(this._downloadList.addView(this._downloadView));
  },

  _maybeRecordCompletedDownload(download) {
    this.tagDownloadOwner(download);
    if (
      !download?.stopped ||
      !download.succeeded ||
      this._recordedDownloads.has(download)
    ) {
      return;
    }
    this._recordedDownloads.add(download);
    this.recordDownload(download).catch((ex) => {
      this._recordedDownloads.delete(download);
      console.error("BrandActivityStore: failed to record download", ex);
    });
  },

  tagDownloadOwner(download) {
    const source = download?.source;
    const owner = resolveDownloadUserContextId(download);
    if (source && owner !== null && source.userContextId !== owner) {
      source.userContextId = owner;
    }
    return owner;
  },

  async recordDownload(download) {
    if (!download?.succeeded || download.source?.isPrivate) {
      return null;
    }
    const context = this.tagDownloadOwner(download);
    if (context === null || !download.source) {
      return null;
    }
    const brand = await BrandCatalog.getByContextId(context);
    if (!brand || BrandCatalog.isDeletionPendingCached(context)) {
      return null;
    }
    const url = sanitizeUrl(download.source.url) ?? "";
    const target = download.target.path;
    const start = Number(download.startTime) || 0;
    const id = urlHash(JSON.stringify([brand.uuid, url, target, start]));
    await this._withDatabase(brand.uuid, (db) =>
      db.execute(
        `INSERT OR REPLACE INTO downloads
      (id,brand_id,user_context_id,url_hash,sanitized_url,target_path,state,bytes_received,total_bytes,started_at,ended_at)
      VALUES(:id,:uuid,:context,:hash,:url,:target,'completed',:received,:total,:start,:end)`,
        {
          id,
          uuid: brand.uuid,
          context,
          hash: urlHash(url),
          url,
          target,
          received: download.currentBytes ?? download.totalBytes ?? 0,
          total: download.totalBytes ?? -1,
          start,
          end: Number(download.endTime) || Date.now(),
        },
      ),
    );
    BrandCatalog.notifyListeners("library");
    return id;
  },

  _databasePathForBrand(uuid) {
    assertBrandUuid(uuid);
    return PathUtils.join(
      PathUtils.profileDir,
      ACTIVITY_DIRECTORY,
      uuid + ".sqlite",
    );
  },

  _run(operation) {
    const result = this._queue.then(operation);
    this._queue = result.catch(() => {});
    return result;
  },

  async _closeDatabase(db) {
    try {
      await db.execute("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch (ex) {
      console.error("BrandActivityStore: activity checkpoint failed", ex);
    }
    await db.close();
  },

  // Queue eviction, opening, use and deletion together. A fifth connection is
  // never opened while the least recently used connection is still closing.
  _withDatabase(uuid, callback) {
    return this._run(async () => {
      await BrandCatalog.init();
      await BrandCatalog.assertBrandWritable(uuid);
      let db = this._pool.get(uuid);
      if (db) {
        this._pool.delete(uuid);
      } else {
        const path = this._databasePathForBrand(uuid);
        if (this._pool.size >= MAX_OPEN_ACTIVITY_DATABASES) {
          const [key, victim] = this._pool.entries().next().value;
          await this._closeDatabase(victim);
          this._pool.delete(key);
        }
        await IOUtils.makeDirectory(PathUtils.parent(path), {
          permissions: 0o700,
        });
        db = await Sqlite.openConnection({ path });
        try {
          const [, , , , [row]] = await Promise.all([
            db.execute("PRAGMA journal_mode=WAL"),
            db.execute("PRAGMA synchronous=NORMAL"),
            db.execute("PRAGMA wal_autocheckpoint=64"),
            db.execute("PRAGMA journal_size_limit=2097152"),
            db.execute("PRAGMA user_version"),
          ]);
          const version = row.getResultByName("user_version");
          if (version < 1) {
            await db.executeTransaction(async () => {
              const migrate = version === 0 && (await db.tableExists("visits"));
              const ddl = migrate ? ACTIVITY_MIGRATION_0_TO_1 + ACTIVITY_DDL : ACTIVITY_DDL;
              for (const sql of ddl.split(";")
                .map((s) => s.trim())
                .filter(Boolean)) {
                await db.execute(sql);
              }
              await db.execute("PRAGMA user_version = 1");
            });
          }
        } catch (error) {
          await db.close();
          throw error;
        }
      }
      this._pool.set(uuid, db);
      return callback(db);
    });
  },

  async recordCommittedNavigation({
    userContextId,
    url,
    method = "GET",
    title = "",
    time = Date.now(),
  }) {
    const visit = inspectUrl({ url, method });
    if (!visit.ok) {
      return null;
    }
    const brand = await BrandCatalog.getByContextId(userContextId);
    if (!brand || BrandCatalog.isDeletionPendingCached(userContextId)) {
      return null;
    }
    const inserted = await this._withDatabase(brand.uuid, async (db) => {
      const restorable = Number(visit.restorable);
      if (!this._lastVisits.has(db)) {
        const [row] = await db.execute(
          "SELECT sanitized_url, restorable, visited_at FROM visits ORDER BY id DESC LIMIT 1",
        );
        this._lastVisits.set(db, row ? {
          url: rowValue(row, "sanitized_url"),
          restorable: rowValue(row, "restorable"),
          time: rowValue(row, "visited_at"),
        } : null);
      }
      const last = this._lastVisits.get(db);
      if (last?.url === visit.url && last.restorable === restorable &&
          Math.abs(time - last.time) < VISIT_DEDUP_WINDOW_MS) {
        return false;
      }
      await execCached(
        db,
        `INSERT INTO visits
      (brand_id,user_context_id,url_hash,sanitized_url,title,restorable,visited_at)
      VALUES(:uuid,:userContextId,:hash,:url,:title,:restorable,:time)`,
        {
          uuid: brand.uuid,
          userContextId,
          hash: urlHash(visit.url),
          url: visit.url,
          title,
          restorable,
          time,
        },
      );
      this._lastVisits.set(db, { url: visit.url, restorable, time });
      return true;
    });
    if (inserted) {
      BrandCatalog.notifyListeners("library");
    }
    return visit;
  },

  searchHistory(uuid, query = "", limit = 100, { restorableOnly = false } = {}) {
    return this._withDatabase(uuid, async (db) => {
      const rows = await execCached(
        db,
        `SELECT * FROM visits
        WHERE (:restorableOnly = 0 OR restorable = 1)
        AND (sanitized_url LIKE :pattern ESCAPE '\\' OR title LIKE :pattern ESCAPE '\\')
        ORDER BY visited_at DESC, id DESC LIMIT :limit`,
        {
          pattern: "%" + escapeLike(query) + "%",
          limit: normalizeLimit(limit),
          restorableOnly: Number(restorableOnly),
        },
      );
      return rows.map(rowToHistory);
    });
  },

  async clearBrandHistory(uuid) {
    await this._withDatabase(uuid, async (db) => {
      await db.execute("DELETE FROM visits");
      this._lastVisits.set(db, null);
    });
    BrandCatalog.notifyListeners("library");
  },

  async getLastVisitForPrePath(userContextId, prePath) {
    const brand = await BrandCatalog.getByContextId(userContextId);
    if (!brand) {
      return null;
    }
    const origin = prePathFor(prePath);
    return this._withDatabase(brand.uuid, async (db) => {
      const rows = await execCached(
        db,
        `SELECT * FROM visits WHERE sanitized_url=:origin OR
        substr(sanitized_url,1,length(:origin)+1)=:origin||'/' ORDER BY visited_at DESC,id DESC LIMIT 1`,
        { origin },
      );
      return rows.length ? rowToHistory(rows[0]) : null;
    });
  },

  listDownloads(uuid, limit = 200) {
    return this._withDatabase(uuid, async (db) => {
      const rows = await execCached(
        db,
        "SELECT * FROM downloads ORDER BY ended_at DESC LIMIT :limit",
        { limit: normalizeLimit(limit) },
      );
      return rows.map((r) => {
        const path = r.getResultByName("target_path");
        return {
          id: r.getResultByName("id"),
          name: PathUtils.filename(path),
          targetPath: path,
          url: r.getResultByName("sanitized_url"),
          timestamp: r.getResultByName("ended_at"),
        };
      });
    });
  },

  deleteBrandActivity(uuid) {
    return this._run(async () => {
      const path = this._databasePathForBrand(uuid);
      await this._pool.get(uuid)?.close();
      this._pool.delete(uuid);
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        await IOUtils.remove(path + suffix, { ignoreAbsent: true });
      }
      BrandCatalog.notifyListeners("library");
    });
  },

  async shutdown() {
    try {
      Services.obs.removeObserver(this, "domwindowopened");
    } catch (ex) {}
    for (let window of Services.wm.getEnumerator("navigator:browser")) {
      this.detachWindow(window);
    }
    if (this._downloadInitPromise) {
      await this._downloadInitPromise.catch(() => {});
      this._downloadInitPromise = null;
    }
    if (this._downloadList && this._downloadView) {
      try {
        await Promise.resolve(
          this._downloadList.removeView(this._downloadView),
        );
      } catch (ex) {}
    }
    await this._run(async () => {
      for (const db of this._pool.values()) {
        await this._closeDatabase(db);
      }
      this._pool.clear();
    });
    this._initPromise = null;
  },
};
