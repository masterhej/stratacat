/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { agentError } from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";

const lazy = {};
if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.defineESModuleGetters === "function") {
  ChromeUtils.defineESModuleGetters(lazy, {
    BrandBookmarks: "resource:///modules/brandbrowser/BrandBookmarks.sys.mjs",
    BrandActivityStore: "resource:///modules/brandbrowser/BrandActivityStore.sys.mjs",
    PlacesUtils: "resource://gre/modules/PlacesUtils.sys.mjs",
  });
}

function clampPaging(limit = 50, cursor = 0) {
  const lim = Math.min(200, Math.max(1, Math.floor(Number(limit) || 50)));
  const off = Math.max(0, Math.floor(Number(cursor) || 0));
  return { limit: lim, cursor: off };
}

function validateBookmarkUrl(rawUrl) {
  const str = String(rawUrl ?? "").trim();
  if (!str) {
    throw agentError("invalid_url", "Bookmark URL is required", { rpcCode: -32602 });
  }
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    throw agentError("invalid_url", `Invalid bookmark URL: ${str}`, { rpcCode: -32602 });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw agentError("invalid_url", `Bookmark URL must use http:// or https:// (got ${parsed.protocol})`, { rpcCode: -32602 });
  }
  return parsed.href;
}

export class BrandAgentActivityService {
  constructor({
    bookmarks = null,
    placesBookmarks = null,
    activityStore = null,
  } = {}) {
    this._bookmarksOverride = bookmarks;
    this._placesBookmarksOverride = placesBookmarks;
    this._activityStoreOverride = activityStore;
  }

  _bookmarks() {
    return this._bookmarksOverride ?? lazy.BrandBookmarks ?? null;
  }

  _placesBookmarks() {
    return this._placesBookmarksOverride ?? lazy.PlacesUtils?.bookmarks ?? null;
  }

  _activityStore() {
    return this._activityStoreOverride ?? lazy.BrandActivityStore ?? null;
  }

  async listBookmarks(session, { query = "", limit = 50, cursor = 0 } = {}) {
    const bm = this._bookmarks();
    if (!bm || typeof bm.listBookmarksForBrand !== "function") {
      throw agentError("storage_unavailable", "BrandBookmarks service is unavailable");
    }
    const { limit: lim, cursor: off } = clampPaging(limit, cursor);
    const q = String(query ?? "").trim().toLocaleLowerCase();
    const all = await bm.listBookmarksForBrand(session.brandUuid);
    const filtered = q
      ? all.filter(item =>
          String(item?.title ?? "").toLocaleLowerCase().includes(q) ||
          String(item?.url ?? "").toLocaleLowerCase().includes(q),
        )
      : all;
    const slice = filtered.slice(off, off + lim).map(item => ({
      id: String(item.id ?? ""),
      url: String(item.url ?? ""),
      title: String(item.title ?? ""),
    }));
    const hasMore = off + lim < filtered.length;
    return {
      bookmarks: slice,
      ...(hasMore ? { next_cursor: off + lim } : {}),
    };
  }

  async addBookmark(session, { url, title = "" } = {}) {
    const bm = this._bookmarks();
    const placesBm = this._placesBookmarks();
    if (!bm || !placesBm || typeof bm.ensureBrandFolder !== "function") {
      throw agentError("storage_unavailable", "BrandBookmarks service is unavailable");
    }
    const href = validateBookmarkUrl(url);
    const cleanTitle = String(title ?? "").trim() || href;
    const parentGuid = await bm.ensureBrandFolder(session.brandUuid);
    const inserted = await placesBm.insert({
      parentGuid,
      url: href,
      title: cleanTitle,
    });
    return {
      ok: true,
      bookmark: {
        id: String(inserted?.guid ?? ""),
        url: String(inserted?.url ?? href),
        title: String(inserted?.title ?? cleanTitle),
      },
    };
  }

  async removeBookmark(session, { id = "" } = {}) {
    const bm = this._bookmarks();
    const placesBm = this._placesBookmarks();
    if (!bm || !placesBm || typeof bm.isBookmarkInBrand !== "function") {
      throw agentError("storage_unavailable", "BrandBookmarks service is unavailable");
    }
    const guid = String(id ?? "").trim();
    if (!guid) {
      throw agentError("invalid_params", "Bookmark id is required", { rpcCode: -32602 });
    }
    const owned = await bm.isBookmarkInBrand(guid, session.brandUuid);
    if (!owned) {
      throw agentError(
        "unauthorized_scope",
        "Bookmark does not exist in this brand profile",
        { rpcCode: -32001 },
      );
    }
    await placesBm.remove(guid);
    return { ok: true, removed: true };
  }

  async searchHistory(session, { query = "", limit = 50, cursor = 0 } = {}) {
    const store = this._activityStore();
    if (!store || typeof store.searchHistory !== "function") {
      throw agentError("storage_unavailable", "BrandActivityStore service is unavailable");
    }
    const { limit: lim, cursor: off } = clampPaging(limit, cursor);
    const fetchLimit = Math.min(1000, off + lim + 1);
    const rows = await store.searchHistory(session.brandUuid, String(query ?? ""), fetchLimit);
    const slice = rows.slice(off, off + lim).map(entry => ({
      url: String(entry.url ?? ""),
      title: String(entry.title ?? ""),
      timestamp: Number(entry.timestamp ?? entry.time ?? 0),
    }));
    const hasMore = rows.length > off + lim;
    return {
      history: slice,
      ...(hasMore ? { next_cursor: off + lim } : {}),
    };
  }

  async downloadsHistory(session, { limit = 50, cursor = 0 } = {}) {
    const store = this._activityStore();
    if (!store || typeof store.listDownloads !== "function") {
      throw agentError("storage_unavailable", "BrandActivityStore service is unavailable");
    }
    const { limit: lim, cursor: off } = clampPaging(limit, cursor);
    const fetchLimit = Math.min(1000, off + lim + 1);
    const rows = await store.listDownloads(session.brandUuid, fetchLimit);
    const slice = rows.slice(off, off + lim).map(entry => ({
      id: String(entry.id ?? ""),
      name: String(entry.name ?? ""),
      url: String(entry.url ?? ""),
      timestamp: Number(entry.timestamp ?? 0),
    }));
    const hasMore = rows.length > off + lim;
    return {
      downloads: slice,
      ...(hasMore ? { next_cursor: off + lim } : {}),
    };
  }
}
