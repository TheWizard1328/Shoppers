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

export {
  buildLinkedStoreLocationMap,
  filterRowsToSquareLinkedStores,
} from "./squareStoreLinkRules";

// ── Loader ──────────────────────────────────────────────────────────────────
// Offline-first, like every other read behind this banner: IndexedDB first, the
// API only when IDB has nothing (fresh install), then a five-minute app-wide
// cache shared by all mounted copies. The banner is mounted in several places at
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
      let stores = await readIdb(offlineDB?.STORES?.STORES);
      let configs = await readIdb(offlineDB?.STORES?.SQUARE_LOCATION_CONFIGS);
      if (!stores.length) {
        stores = await base44.entities.Store.list().catch(() => []);
      }
      if (!configs.length) {
        configs = await base44.entities.SquareLocationConfig.list().catch(() => []);
      }
      if (!Array.isArray(stores) || stores.length === 0) return null;
      const map = buildLinkedStoreLocationMap(stores, configs || []);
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
