/**
 * Which stores can actually be refunded on Square?
 *
 * OWNER RULE (Dec 24 2026): "for that cod refund requested badge on the dashboard
 * for myself the app owner that shows all the requested refunds we need to make
 * sure that the only refunds that show in there are for stores that have a linked
 * Square location. Because I'm seeing one for Beverly but Beverly doesn't have a
 * square card or Square location set up for it."
 *
 * The refund badge has exactly one action: mark the COD refunded on the Square
 * Balances page. A store with no linked Square location has no card and no
 * location there, so its row can never be cleared and just sits on the badge
 * forever. Beverly's $16.37 Dec 10 failed COD (returned) was that row.
 *
 * The linkage is the same one the rest of the app uses (StopCardActionButtons'
 * hasValidSquareLocation, SquareBalancesView's store→location map): a store's
 * square_location_config_id must resolve to a SquareLocationConfig record that
 * carries a real square_location_id. A config id pointing at a missing or
 * location-less config does not count.
 *
 * Pure helpers plus one cached offline-first loader. No React.
 */

/**
 * Map of store id -> square_location_id, for linked stores only.
 * @param {Array<object>} stores
 * @param {Array<object>} configs  SquareLocationConfig records
 * @returns {Map<string,string>}
 */
export function buildLinkedStoreLocationMap(stores, configs) {
  const locationByConfigId = new Map();
  (Array.isArray(configs) ? configs : []).forEach((c) => {
    const loc = String(c?.square_location_id || '').trim();
    if (c?.id && loc) locationByConfigId.set(String(c.id), loc);
  });
  const map = new Map();
  (Array.isArray(stores) ? stores : []).forEach((st) => {
    if (!st?.id) return;
    const configId = String(st.square_location_config_id || '').trim();
    if (!configId) return;
    const loc = locationByConfigId.get(configId);
    if (loc) map.set(String(st.id), loc);
  });
  return map;
}

/**
 * Keep only the rows whose store has a linked Square location.
 *
 * When the linkage could not be read at all (null), every row is kept: hiding a
 * real refund because a read failed is worse than showing a row that cannot be
 * actioned, and the caller only passes null in that case.
 *
 * @param {Array<object>} rows  Delivery-like records carrying store_id
 * @param {Map<string,string>|null} linkedMap
 * @returns {Array<object>}
 */
export function filterRowsToSquareLinkedStores(rows, linkedMap) {
  const list = Array.isArray(rows) ? rows : [];
  if (!linkedMap) return list;
  return list.filter((d) => d && linkedMap.has(String(d?.store_id || '')));
}
