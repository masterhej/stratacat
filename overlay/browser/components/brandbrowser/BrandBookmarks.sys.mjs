import { PlacesUtils } from "resource://gre/modules/PlacesUtils.sys.mjs";
import { PrivateBrowsingUtils } from "resource://gre/modules/PrivateBrowsingUtils.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  BrandWindowController: "resource:///modules/brandbrowser/BrandWindowController.sys.mjs",
  PlacesBrowserStartup: "moz-src:///browser/components/places/PlacesBrowserStartup.sys.mjs",
});

const bookmarks = PlacesUtils.bookmarks;
const containerKey = "bookmarks_container_guid";
const roots = new Map();
const rootGuids = new Set();
const folderGuids = new Set();
const lastWindowScope = new WeakMap();
const delayedStartupTopic = "browser-delayed-startup-finished";
let deferredWindows = new WeakSet();
let deferredCount = 0;
// Native Places views need a synchronous answer even while a repair is queued.
// Keep the parent edges (no URLs or titles) current from Places notifications.
const parents = new Map();
let indexed = false;
let revision = 0;
const events = [
  "bookmark-added", "bookmark-removed", "bookmark-moved",
  "bookmark-title-changed", "bookmark-url-changed",
];
let ready;
let containerGuid;
let queue = Promise.resolve();
let placesStartupReady;
let cancelPlacesStartupWait;
let shuttingDown = false;

// Serialize root creation, repair and deletion across windows and URL bar queries.
function serialize(operation) {
  const result = queue.then(operation);
  queue = result.catch(() => {});
  return result;
}

function newGuid() {
  return ChromeUtils.base64URLEncode(crypto.getRandomValues(new Uint8Array(9)), {
    pad: false,
  });
}

// Persist the reservation first so a retry after interruption uses the same GUID.
// A coincidentally named folder in an existing profile belongs to its original owner.
async function ensureFolder(guid, parentGuid, title, reserve) {
  const folder = guid && await bookmarks.fetch(guid);
  if (folder?.type === bookmarks.TYPE_FOLDER && !PlacesUtils.isRootItem(guid)) {
    if (folder.parentGuid !== parentGuid) {
      await bookmarks.update({ guid, parentGuid, index: bookmarks.DEFAULT_INDEX });
    }
    return guid;
  }
  if (!guid || folder) {
    guid = newGuid();
    await reserve(guid);
  }
  await bookmarks.insert({ guid, parentGuid, title, type: bookmarks.TYPE_FOLDER });
  return guid;
}

function isUnder(guid, ancestor) {
  if (!ancestor) {
    return false;
  }
  const seen = new Set();
  while (guid && !seen.has(guid)) {
    if (guid === ancestor) {
      return true;
    }
    seen.add(guid);
    guid = parents.get(guid);
  }
  return false;
}

function managedAncestor(guid) {
  const seen = new Set();
  while (guid && !seen.has(guid)) {
    if (guid === containerGuid || rootGuids.has(guid)) {
      return guid;
    }
    seen.add(guid);
    guid = parents.get(guid);
  }
  return null;
}

function containsOwnedFolder(guid) {
  return isUnder(containerGuid, guid) ||
    Array.from(roots.values()).some(root => root !== guid && isUnder(root, guid));
}

async function restoreMappedFolder(guid, parentGuid) {
  if (guid && parentGuid && parents.has(guid) && parents.has(parentGuid) &&
      !PlacesUtils.isRootItem(guid) && parents.get(guid) !== parentGuid) {
    await bookmarks.update({ guid, parentGuid, index: bookmarks.DEFAULT_INDEX });
  }
}

async function restoreNestedRoots(guid) {
  for (const other of roots.values()) {
    if (other !== guid && isUnder(other, guid)) {
      await restoreMappedFolder(other, containerGuid);
    }
  }
}

async function ensureContainer() {
  containerGuid = await ensureFolder(containerGuid, bookmarks.unfiledGuid, "Profile Bookmarks",
    async guid => {
      await BrandCatalog.setMeta(containerKey, guid);
      containerGuid = guid;
    });
}

async function ensureBrandFolder(uuid) {
  const brand = await BrandCatalog.assertBrandWritable(uuid);
  await ensureContainer();
  const guid = await ensureFolder(roots.get(uuid), containerGuid, brand.name,
    async value => {
      await BrandCatalog.setBrandBookmarkRoot(uuid, value);
      rootGuids.delete(roots.get(uuid));
      roots.set(uuid, value);
      rootGuids.add(value);
    });
  await restoreNestedRoots(guid);
  return guid;
}

// Delete the observed children first. A concurrent Places move must never
// turn removal of an empty folder into recursive deletion of a foreign root.
async function removeOwnedTree(root) {
  const rows = await PlacesUtils.withConnectionWrapper("BrandBookmarks.removeOwnedTree", db =>
    db.executeCached(`WITH RECURSIVE subtree(id, guid, depth, path) AS (
        SELECT root.id, root.guid, 0, CAST(',' || root.id || ',' AS TEXT) AS path
        FROM moz_bookmarks root WHERE root.guid=:root
        UNION ALL
        SELECT b.id, b.guid, s.depth + 1, s.path || b.id || ','
        FROM moz_bookmarks b JOIN subtree s ON b.parent=s.id
        WHERE s.depth < 64 AND instr(s.path, ',' || b.id || ',') = 0
      ) SELECT guid FROM subtree ORDER BY depth DESC`, { root }));
  for (const row of rows) {
    const guid = row.getResultByName("guid");
    const current = await bookmarks.fetch(guid);
    if (!current) {
      continue;
    }
    if (parents.get(root) !== containerGuid || parents.get(containerGuid) !== bookmarks.unfiledGuid ||
        containsOwnedFolder(root) || (guid !== root && !isUnder(current.parentGuid, root))) {
      throw new Error("Profile bookmark membership changed during deletion");
    }
    await bookmarks.remove(guid, { preventRemovalOfNonEmptyFolders: true });
  }
}

async function repairBrand(uuid) {
  if (BrandCatalog.isDeletionPendingCached(uuid)) {
    await restoreMappedFolder(roots.get(uuid), containerGuid);
  } else if (BrandCatalog.getCachedBrand(uuid)) {
    await ensureBrandFolder(uuid);
  }
}

function windowScope(win) {
  const uuid = BrandBookmarks.getActiveBrandUuidForWindow(win);
  return uuid ? `${uuid}/${BrandBookmarks.getCachedFolderGuid(uuid) ?? ""}` : "global";
}

// Reading the lazy gURLBar getter before browser.xhtml creates #urlbar
// can leave the window without a URL bar for the rest of its lifetime.
function isWindowReadyForRefresh(win) {
  if (!win || win.closed || (win.gBrowserInit && !win.gBrowserInit.delayedStartupFinished)) {
    return false;
  }
  const doc = win.document;
  if (doc?.readyState && doc.readyState !== "complete") {
    return false;
  }
  return typeof doc?.getElementById !== "function" || !!doc.getElementById("urlbar");
}

function deferRefresh(win) {
  if (!win || win.closed || shuttingDown || deferredWindows.has(win)) {
    return;
  }
  deferredWindows.add(win);
  if (++deferredCount === 1) {
    Services.obs.addObserver(onDelayedStartup, delayedStartupTopic);
  }
  // A window may close before delayed startup runs.
  win.addEventListener?.("unload", onDeferredUnload, { once: true });
}

function onDeferredUnload(event) {
  cancelDeferredRefresh(event.currentTarget);
}

function cancelDeferredRefresh(win) {
  if (deferredWindows.delete(win)) {
    win.removeEventListener?.("unload", onDeferredUnload);
    if (--deferredCount === 0) {
      Services.obs.removeObserver(onDelayedStartup, delayedStartupTopic);
    }
  }
}

function onDelayedStartup(win) {
  if (!deferredWindows.has(win)) {
    return;
  }
  if (shuttingDown || win.closed) {
    cancelDeferredRefresh(win);
    return;
  }
  try {
    refreshWindow(win);
  } catch (error) {
    console.error(error);
  }
}

function refreshViews(force = false) {
  for (const win of Services.wm.getEnumerator("navigator:browser")) {
    if (!isWindowReadyForRefresh(win)) {
      deferRefresh(win);
      continue;
    }
    if (force || windowScope(win) !== lastWindowScope.get(win)) {
      try {
        refreshWindow(win);
      } catch (error) {
        console.error(error);
      }
    }
  }
  if (force) {
    for (const win of Services.wm.getEnumerator("Places:Organizer")) {
      for (const tree of win.document.querySelectorAll('tree[is="places-tree"]')) {
        if (tree.view && tree.result?.root) {
          try {
            tree.view.QueryInterface(Ci.nsINavHistoryResultObserver).invalidateContainer(tree.result.root);
          } catch (error) {
            console.error(error);
          }
        }
      }
    }
  }
}

function placesChanged(changes) {
  revision++;
  const invalid = new Set();
  let ownershipChanged = false;
  for (const ev of changes) {
    const isRoot = ev.guid === containerGuid || rootGuids.has(ev.guid);
    const expectedParent = ev.guid === containerGuid ? bookmarks.unfiledGuid : containerGuid;
    const restoreOnStartup = ev.source === bookmarks.SOURCES.RESTORE_ON_STARTUP;
    if (ev.type === "bookmark-removed") {
      parents.delete(ev.guid);
      folderGuids.delete(ev.guid);
      if (isRoot && !restoreOnStartup) {
        invalid.add(ev.guid);
      }
    } else if (ev.type === "bookmark-added" || ev.type === "bookmark-moved") {
      if (ev.parentGuid !== ev.guid) {
        parents.set(ev.guid, ev.parentGuid);
      } else {
        parents.delete(ev.guid);
      }
      if (ev.itemType === bookmarks.TYPE_FOLDER) {
        folderGuids.add(ev.guid);
      }
      if (indexed && ev.type === "bookmark-moved") {
        ownershipChanged ||= managedAncestor(ev.oldParentGuid) !== managedAncestor(ev.parentGuid);
        if (isRoot && ev.parentGuid !== expectedParent && !restoreOnStartup) {
          invalid.add(ev.guid);
        }
      }
    }
  }
  if (indexed) {
    if (ownershipChanged || invalid.size) {
      // A flat result may still contain the same URL after its parent was moved.
      refreshViews(true);
    } else if (changes.some(ev => ev.itemType === bookmarks.TYPE_FOLDER)) {
      refreshViews();
    }
    if (invalid.size) {
      serialize(async () => {
        if (invalid.has(containerGuid)) {
          await restoreMappedFolder(containerGuid, bookmarks.unfiledGuid);
        }
        for (const [uuid, guid] of roots) {
          if (invalid.has(guid) || invalid.has(containerGuid)) {
            await repairBrand(uuid).catch(console.error);
          }
        }
      }).catch(console.error);
    }
  }
  BrandCatalog.notifyListeners("library");
}

function refreshWindow(win) {
  if (!isWindowReadyForRefresh(win)) {
    return;
  }
  cancelDeferredRefresh(win);
  const scope = windowScope(win);
  if (lastWindowScope.has(win)) {
    win.gURLBar?.controller?.cancelQuery();
  }
  if (win.gURLBar?.view?.isOpen) {
    win.gURLBar.view.close();
  }
  win.BookmarkingUI?.switchBrandFolder();
  win.PlacesToolbarHelper?.switchBrandFolder();
  win.BookmarkingUI?.updateStarState();
  win.dispatchEvent(new win.CustomEvent("BrandBookmarksChanged"));
  lastWindowScope.set(win, scope);
}

export const BrandBookmarks = {
  armBrowserPlacesWait() {
    if (shuttingDown || placesStartupReady) {
      return;
    }
    let placesBrowserStartup;
    try {
      placesBrowserStartup = lazy.PlacesBrowserStartup;
    } catch (ex) {
      console.error("BrandBookmarks: PlacesBrowserStartup is unavailable", ex);
      return;
    }
    if (placesBrowserStartup?._placesBrowserInitComplete) {
      return;
    }

    const { promise, resolve } = Promise.withResolvers();
    placesStartupReady = promise;
    const topics = [
      "places-browser-init-complete",
      "profile-change-teardown",
      "quit-application",
    ];
    const finish = () => {
      cancelPlacesStartupWait = null;
      for (const topic of topics) {
        Services.obs.removeObserver(observer, topic);
      }
      resolve();
    };
    const observer = {
      observe(_subject, topic) {
        if (cancelPlacesStartupWait !== finish) {
          return;
        }
        if (topic === "places-browser-init-complete") {
          finish();
        } else {
          BrandBookmarks.cancelBrowserPlacesWait();
        }
      },
    };
    cancelPlacesStartupWait = finish;
    for (const topic of topics) {
      Services.obs.addObserver(observer, topic);
    }

    try {
      // Reading the status starts Places. A locked database delays browser
      // Places completion until the first window is ready.
      const history = PlacesUtils.history;
      if (history.databaseStatus === history.DATABASE_STATUS_LOCKED) {
        cancelPlacesStartupWait?.();
      }
    } catch (ex) {
      console.error("BrandBookmarks: Places database status is unavailable", ex);
      cancelPlacesStartupWait?.();
    }
  },

  cancelBrowserPlacesWait() {
    shuttingDown = true;
    cancelPlacesStartupWait?.();
  },

  init() {
    return ready ??= serialize(async () => {
      if (placesStartupReady) {
        await placesStartupReady;
      }
      if (shuttingDown) {
        return;
      }
      await BrandCatalog.init();
      const [savedContainerGuid, savedRoots] = await Promise.all([
        BrandCatalog.getMeta(containerKey),
        typeof BrandCatalog.getAllBrandBookmarkRoots === "function"
          ? BrandCatalog.getAllBrandBookmarkRoots()
          : Promise.resolve(null),
      ]);
      containerGuid = savedContainerGuid;
      if (savedRoots) {
        for (const { uuid } of BrandCatalog.getCachedBrands()) {
          const guid = savedRoots.get(uuid);
          if (guid) {
            roots.set(uuid, guid);
            rootGuids.add(guid);
          }
        }
      } else {
        for (const { uuid } of BrandCatalog.getCachedBrands()) {
          const guid = await BrandCatalog.getBrandBookmarkRoot(uuid);
          if (guid) {
            roots.set(uuid, guid);
            rootGuids.add(guid);
          }
        }
      }
      if (shuttingDown) {
        return;
      }
      // Replay events delivered while reading the snapshot before publishing it.
      const pending = [];
      const collect = changes => pending.push(...changes);
      PlacesUtils.observers.addListener(events, collect);
      try {
        const rows = await PlacesUtils.withConnectionWrapper("BrandBookmarks.init", db =>
          db.executeCached(`SELECT b.guid, p.guid AS parent, b.type FROM moz_bookmarks b
            JOIN moz_bookmarks p ON p.id=b.parent`));
        for (const row of rows) {
          const guid = row.getResultByName("guid");
          const parent = row.getResultByName("parent");
          if (parent && parent !== guid) {
            parents.set(guid, parent);
          }
          if (row.getResultByName("type") === bookmarks.TYPE_FOLDER) {
            folderGuids.add(guid);
          }
        }
        placesChanged(pending);
      } finally {
        PlacesUtils.observers.removeListener(events, collect);
      }
      if (shuttingDown) {
        return;
      }
      PlacesUtils.observers.addListener(events, placesChanged);
      indexed = true;
      const containerValid = Boolean(
        containerGuid &&
        folderGuids.has(containerGuid) &&
        !PlacesUtils.isRootItem(containerGuid) &&
        parents.get(containerGuid) === bookmarks.unfiledGuid,
      );
      if (!containerValid) {
        await restoreMappedFolder(containerGuid, bookmarks.unfiledGuid).catch(console.error);
      }
      for (const { uuid } of BrandCatalog.getCachedBrands()) {
        const guid = roots.get(uuid);
        const healthy = containerValid &&
          guid &&
          folderGuids.has(guid) &&
          !PlacesUtils.isRootItem(guid) &&
          parents.get(guid) === containerGuid &&
          !containsOwnedFolder(guid);
        if (!healthy) {
          await repairBrand(uuid).catch(console.error);
        }
      }
      refreshViews(true);
    }).catch(error => {
      if (!indexed) {
        roots.clear();
        rootGuids.clear();
        folderGuids.clear();
        parents.clear();
        ready = null;
      }
      throw error;
    });
  },

  async ensureBrandFolder(uuid) {
    await this.init();
    return serialize(() => ensureBrandFolder(uuid));
  },

  getCachedFolderGuid(uuid) {
    const guid = roots.get(uuid);
    return guid && parents.get(guid) === containerGuid &&
      parents.get(containerGuid) === bookmarks.unfiledGuid &&
      !BrandCatalog.isDeletionPendingCached(uuid) && !containsOwnedFolder(guid) ? guid : null;
  },

  hasIndexedItem(guid) {
    return indexed && parents.has(guid);
  },

  isManagedItem(guid) {
    return !indexed || !!managedAncestor(guid);
  },

  isManagedFolder(guid) {
    return this.isManagedItem(guid);
  },

  get revision() {
    return revision;
  },

  getManagedFolderGuids() {
    const managed = new Set(rootGuids);
    if (containerGuid) {
      managed.add(containerGuid);
    }
    for (const guid of folderGuids) {
      if (this.isManagedFolder(guid)) {
        managed.add(guid);
      }
    }
    return Array.from(managed);
  },

  isHiddenInTree(rootGuid, nodeGuid) {
    if (!nodeGuid) {
      return false;
    }
    if (!indexed || !rootGuid || !this.isManagedFolder(rootGuid)) {
      return this.isManagedItem(nodeGuid);
    }
    // Also applies to flat search results and folder shortcuts. Stop at the
    // nearest owned root so a temporarily nested foreign root stays private.
    const seen = new Set();
    for (let guid = nodeGuid; guid && !seen.has(guid); guid = parents.get(guid)) {
      if (guid === rootGuid) {
        return false;
      }
      if (guid === containerGuid || rootGuids.has(guid)) {
        break;
      }
      seen.add(guid);
    }
    return true;
  },

  async isInsideBrandContainer(bookmarkOrGuid) {
    await this.init();
    const guid = typeof bookmarkOrGuid === "string" ? bookmarkOrGuid : bookmarkOrGuid?.guid;
    return this.isManagedItem(guid);
  },

  async hasGlobalUnfiledBookmarks() {
    await this.init();
    const { childCount } = await bookmarks.fetch(bookmarks.unfiledGuid);
    const managed = new Set([containerGuid, ...roots.values()]);
    let count = childCount;
    for (const guid of managed) {
      if (parents.get(guid) === bookmarks.unfiledGuid) {
        count--;
      }
    }
    return count > 0;
  },

  getActiveBrandUuidForWindow(win) {
    if (!win?.gBrowser || PrivateBrowsingUtils.isWindowPrivate(win)) {
      return null;
    }
    const controller = lazy.BrandWindowController.forWindow(win);
    if (controller?.chromeReady) {
      return controller.active_brand_uuid ?? null;
    }
    const contextId = win.gBrowser.selectedTab?.userContextId;
    return BrandCatalog.getCachedBrandByContextId(contextId)?.uuid ?? null;
  },

  getActiveFolderGuidForWindow(win) {
    return this.getCachedFolderGuid(this.getActiveBrandUuidForWindow(win));
  },

  async isBookmarkInBrand(bookmarkOrGuid, uuid) {
    await this.init();
    const guid = typeof bookmarkOrGuid === "string" ? bookmarkOrGuid : bookmarkOrGuid?.guid;
    return isUnder(parents.get(guid), this.getCachedFolderGuid(uuid));
  },

  async filterBookmarksForBrand(items, uuid) {
    await this.init();
    const root = this.getCachedFolderGuid(uuid);
    return items.filter(item => {
      const guid = typeof item === "string" ? item : item?.guid;
      return parents.has(guid) &&
        (uuid ? isUnder(parents.get(guid), root) : !this.isManagedItem(guid));
    });
  },

  async listBookmarksForBrand(uuid) {
    if (BrandCatalog.isDeletionPendingCached(uuid)) {
      return [];
    }
    if (!this.getCachedFolderGuid(uuid)) {
      await this.ensureBrandFolder(uuid);
    }
    const guid = this.getCachedFolderGuid(uuid);
    if (!guid) {
      return [];
    }
    const rows = await PlacesUtils.withConnectionWrapper(
      "BrandBookmarks.listBookmarksForBrand",
      db => db.executeCached(
        `WITH RECURSIVE subtree(id, depth, path) AS (
           SELECT root.id, 0, CAST(',' || root.id || ',' AS TEXT) AS path
           FROM moz_bookmarks root
           JOIN moz_bookmarks container ON container.id=root.parent
           JOIN moz_bookmarks unfiled ON unfiled.id=container.parent
           WHERE root.guid=:guid AND container.guid=:container AND unfiled.guid=:unfiled
           UNION ALL
           SELECT b.id, s.depth + 1, s.path || b.id || ','
           FROM moz_bookmarks b JOIN subtree s ON b.parent=s.id
           WHERE s.depth < 64 AND instr(s.path, ',' || b.id || ',') = 0
             AND b.guid NOT IN (SELECT value FROM json_each(:ownedFolders))
         )
         SELECT b.guid, b.title, p.url FROM subtree s
         JOIN moz_bookmarks b ON b.id=s.id JOIN moz_places p ON p.id=b.fk
         WHERE b.type=:type AND p.url NOT LIKE 'place:%' ORDER BY b.dateAdded DESC`,
        { guid, container: containerGuid, unfiled: bookmarks.unfiledGuid,
          ownedFolders: JSON.stringify([containerGuid, ...roots.values()]), type: bookmarks.TYPE_BOOKMARK },
      ),
    );
    if (this.getCachedFolderGuid(uuid) !== guid) {
      return [];
    }
    return rows.filter(row => isUnder(row.getResultByName("guid"), guid)).map(row => ({
      id: row.getResultByName("guid"),
      type: "bookmark",
      url: row.getResultByName("url"),
      title: row.getResultByName("title"),
    }));
  },

  async deleteBrandFolder(uuid) {
    await this.init();
    return serialize(async () => {
      if (!indexed) {
        throw new Error("Places bookmark roots are not indexed");
      }
      const guid = roots.get(uuid);
      if (parents.has(guid)) {
        if (!containerGuid || !parents.has(containerGuid)) {
          await ensureContainer();
        }
        await restoreMappedFolder(containerGuid, bookmarks.unfiledGuid);
        await restoreMappedFolder(guid, containerGuid);
        await restoreNestedRoots(guid);
        if (PlacesUtils.isRootItem(guid) || parents.get(guid) !== containerGuid ||
            parents.get(containerGuid) !== bookmarks.unfiledGuid || containsOwnedFolder(guid)) {
          throw new Error("Cannot safely remove the Profile bookmark folder");
        }
        await removeOwnedTree(guid);
      }
      roots.delete(uuid);
      rootGuids.delete(guid);
    });
  },

  async onBrandSwitched(win, uuid) {
    if (!isWindowReadyForRefresh(win) || this.getActiveBrandUuidForWindow(win) !== uuid) {
      return;
    }
    if (lastWindowScope.get(win) !== windowScope(win)) {
      refreshWindow(win);
    }
    if (uuid && !this.getCachedFolderGuid(uuid) && !BrandCatalog.isDeletionPendingCached(uuid)) {
      await this.ensureBrandFolder(uuid);
      if (isWindowReadyForRefresh(win) && this.getActiveBrandUuidForWindow(win) === uuid) {
        refreshWindow(win);
      }
    }
  },

  async shutdown() {
    this.cancelBrowserPlacesWait();
    if (deferredCount) {
      Services.obs.removeObserver(onDelayedStartup, delayedStartupTopic);
      for (const win of Services.wm.getEnumerator("navigator:browser")) {
        if (deferredWindows.has(win)) {
          win.removeEventListener?.("unload", onDeferredUnload);
        }
      }
      deferredWindows = new WeakSet();
      deferredCount = 0;
    }
    await ready?.catch(console.error);
    if (indexed) {
      PlacesUtils.observers.removeListener(events, placesChanged);
    }
    await queue;
    roots.clear();
    rootGuids.clear();
    folderGuids.clear();
    parents.clear();
    indexed = false;
    ready = null;
    placesStartupReady = null;
    containerGuid = null;
    shuttingDown = false;
  },
};
