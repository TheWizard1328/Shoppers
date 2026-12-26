/**
 * Which stores can actually be refunded on Square? — the loader.
 *
 * OWNER RULE (Dec 24 2026): only refunds for stores with a linked Square
 * location belong on the refund badge, because a store with no Square location
 * has nothing to mark refunded and its row could never be cleared. Beverly's
 * $16.37 Dec 10 failed COD was that row.
 *
 * The pure rules live in squareStoreLinkRules.js so they can be tested without
 * the SDK. This file adds one offline-first, app-wide cached read of the store ->
 * Square location map, shared by every mounted copy of the banner.
 */

import { base44 } from "@/api/base44Client";
import { offlineDB } from "@/components/utils/offlineDatabase";

import {
  buildLinkedStoreLocationMap,
  filterRowsToSquareLinkedStores,
} from "./squareStoreLinkRules";

// Re-exported for callers that only need the pure rules. The import above is what
// gives this file its own binding — `export { x } from` alone does not, which is
// why buildLinkedStoreLocationMap was undefined inside the loader below.
export {
  buildLinkedStoreLocationMap,
  filterRowsToSquareLinkedStores,
};

// ── Loader ──────────────────────────────────────────────────────────────────
// Server-first since Dec 24 2026 (a stale local store copy re-linked Beverly),
// IndexedDB when the API is unreachable, then a five-minute app-wide cache
// shared by all mounted copies. The banner is mounted in several places at
// once, so this must never become one read per copy per render.
const LINK_TTL_MS = 5 * 60 * 1000;
const linkCache = { at: 0, map: null, inFlight: null };

const readIdb = async (storeName) => {
  try {
    const rows = await offlineDB?.getAll?.(storeName);
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
};

/**
 * The store -> Square location map, cached. Returns null when the store list
 * itself is unavailable, which the caller treats as "cannot tell, do not filter".
 */
export async function getLinkedStoreLocationMap({ force = false } = {}) {
  if (!force && linkCache.map && Date.now() - linkCache.at < LINK_TTL_MS) return linkCache.map;
  if (linkCache.inFlight) return linkCache.inFlight;
  linkCache.inFlight = (async () => {
    try {
      // SERVER FIRST (owner report Dec 24 2026: "the Beverly Refunds are still
      // showing up on the panel too", after w699 had already filtered unlinked
      // stores). The linkage was decided from the local copy of the store list,
      // and a store whose square_location_config_id was cleared on the server can
      // still look linked in IndexedDB — so a row for a store that cannot be
      // refunded kept coming back. The store list is small and this is one shared
      // read per five minutes for the whole app, so the authoritative copy wins.
      // Offline (or a failed read) still falls back to the local copy.
      const [serverStores, serverConfigs] = await Promise.all([
        base44.entities.Store.list().catch(() => null),
        base44.entities.SquareLocationConfig.list().catch(() => null),
      ]);
      if (Array.isArray(serverStores) && serverStores.length > 0) {
        const map = buildLinkedStoreLocationMap(serverStores, Array.isArray(serverConfigs) ? serverConfigs : []);
        // An empty map means "could not tell" (no configs read), never "no store
        // is linked": the caller keeps every row rather than emptying the badge.
        if (map.size === 0) return null;
        linkCache.map = map;
        linkCache.at = Date.now();
        return map;
      }

      let stores = await readIdb(offlineDB?.STORES?.STORES);
      let configs = await readIdb(offlineDB?.STORES?.SQUARE_LOCATION_CONFIGS);
      if (!configs.length) {
        configs = await base44.entities.SquareLocationConfig.list().catch(() => []);
      }
      if (!Array.isArray(stores) || stores.length === 0) return null;
      const map = buildLinkedStoreLocationMap(stores, configs || []);
      if (map.size === 0) return null;
      linkCache.map = map;
      linkCache.at = Date.now();
      return map;
    } catch {
      return null;
    } finally {
      linkCache.inFlight = null;
    }
  })();
  return linkCache.inFlight;
}

export const invalidateSquareStoreLinkCache = () => {
  linkCache.map = null;
  linkCache.at = 0;
};