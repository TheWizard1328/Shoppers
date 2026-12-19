import { base44 } from '@/api/base44Client';
import { userHasRole } from '@/components/utils/userRoles';
import { edmontonTodayKey } from '@/components/utils/albertaTime';

/**
 * Calculate total COD amount remaining to collect based on user role and city
 * Uses catalog items (pending collections) as the source of truth
 * Excludes items that have matching payment transactions
 * 
 * @param {Object} currentUser - Current user object with role and store assignments
 * @param {Array} catalogItems - Square catalog items (pending CODs)
 * @param {Array} locationConfigs - Square location configurations
 * @param {Array} stores - Store data
 * @param {Array} transactions - Square transactions to check for payments (optional)
 * @returns {number} - Total COD amount due
 */
export const calculateUserCodTotal = (currentUser, catalogItems = [], locationConfigs = [], stores = [], transactions = []) => {
  if (!currentUser || !catalogItems || catalogItems.length === 0) {
    return 0;
  }

  // Build a set of catalog item IDs that have completed payment transactions
  const paidItemIds = new Set();
  if (transactions && transactions.length > 0) {
    transactions.forEach(txn => {
      if (txn.type === 'collection' && txn.status === 'completed' && txn.square_catalog_object_id) {
        paidItemIds.add(txn.square_catalog_object_id);
      }
    });
  }

  let filteredItems = [];

  // Filter based on user role
  if (userHasRole(currentUser, 'driver')) {
    // Drivers: Only see CODs for their assigned Square locations
    const driverLocationIds = currentUser.square_location_ids || [];
    const squareLocationIds = locationConfigs
      .filter(c => driverLocationIds.includes(c.id))
      .map(c => c.square_location_id);
    
    filteredItems = catalogItems.filter(item => 
      squareLocationIds.includes(item.location_id) && !paidItemIds.has(item.catalog_object_id)
    );
  } else if (userHasRole(currentUser, 'dispatcher')) {
    // Dispatchers: See CODs for stores they manage
    const dispatcherStoreIds = currentUser.store_ids || [];
    filteredItems = catalogItems.filter(item => {
      const config = locationConfigs.find(c => c.square_location_id === item.location_id);
      const store = stores.find(s => s.square_location_config_id === config?.id);
      return store && dispatcherStoreIds.includes(store.id) && !paidItemIds.has(item.catalog_object_id);
    });
  } else if (userHasRole(currentUser, 'admin')) {
    // Admins: See all CODs except paid ones
    filteredItems = catalogItems.filter(item => !paidItemIds.has(item.catalog_object_id));
  }

  // Sum the amounts
  return filteredItems.reduce((sum, item) => sum + (item.price_dollars || 0), 0);
};

/**
 * Calculate outstanding COD balance for a specific driver+date based on delivery records.
 * Outstanding = sum(cod_total_amount_required) - sum(direct payments collected: Debit/Credit/Cheque)
 *
 * @param {Array} deliveries - All deliveries
 * @param {string} driverId - Selected driver ID ('all' or specific ID)
 * @param {string} dateStr - Selected date string (YYYY-MM-DD)
 * @returns {number} - Outstanding COD balance
 */
// Tenders that mean the COD money is already in hand as a card/cheque payment.
// CASE MATTERS IN THE DATA: the payment rows carry 'Debit' and 'credit' and
// 'debit' and 'Credit' (owner report Dec 2 2026: CODs already collected as Debit
// or Credit were still counted on the sidebar badge). The old exact-case
// includes() test silently skipped the lowercase rows.
const CARD_TENDER_TYPES = new Set(['debit', 'credit', 'cheque', 'check']);
const isCardTender = (type) => CARD_TENDER_TYPES.has(String(type || '').trim().toLowerCase());

export const calculateRouteCodBalance = (deliveries = [], driverId, dateStr, driverName = null, includeAllDrivers = false) => {
  if (!deliveries || deliveries.length === 0) return 0;

  let relevant = deliveries.filter(d => d && d.cod_total_amount_required > 0 && !['failed', 'cancelled'].includes(d.status));

  // OWNER RULE (Nov 30 2026): the sidebar badge is per SELECTED driver. Delivery
  // rows carry driver_id (AppUser id) but some rows only have driver_name, and the
  // selected id does not always equal the id stored on the row — matching the id
  // alone left the badge summing every driver's CODs. Match the id, and fall back
  // to the selected driver's name (full or first name) so a selection can never
  // collapse back to the whole day.
  const _selName = String(driverName || '').trim().toLowerCase();
  const _selFirst = _selName.split(/\s+/)[0] || '';
  // OWNER RULE (Dec 2 2026): All Drivers mode and Show All mode both report the
  // fleet total, so the per-driver filter is skipped entirely there.
  if (!includeAllDrivers && driverId && driverId !== 'all') {
    relevant = relevant.filter((d) => {
      if (String(d.driver_id || '') === String(driverId)) return true;
      const dn = String(d.driver_name || '').trim().toLowerCase();
      if (!dn || !_selName) return false;
      return dn === _selName || dn === _selFirst || _selName === dn || _selName.startsWith(dn);
    });
  }
  if (dateStr) {
    const date = typeof dateStr === 'string' ? dateStr : (dateStr instanceof Date ? edmontonTodayKey(dateStr) : null);
    if (date) relevant = relevant.filter(d => d.delivery_date === date);
  }

  // OWNER RULE (Dec 2 2026): the badge is only the money still LEFT to collect.
  // A delivery whose COD was already taken as Debit/Credit/Cheque is not
  // outstanding at all, so it drops out instead of being netted off. Cash is
  // deliberately NOT subtracted: cash in hand is still unprocessed COD.
  // Doing this per delivery (not on the fleet total) stops one delivery's
  // overpayment from hiding another delivery's shortfall.
  let balance = 0;
  relevant.forEach(d => {
    const required = Number(d.cod_total_amount_required) || 0;
    const cardCollected = (Array.isArray(d.cod_payments) ? d.cod_payments : [])
      .reduce((sum, p) => sum + (isCardTender(p?.type) ? (Number(p?.amount) || 0) : 0), 0);
    if (cardCollected >= required - 0.005) return; // fully collected on card/cheque
    balance += Math.max(0, required - cardCollected);
  });

  return Math.round(balance * 100) / 100;
};

/**
 * ACTIVE COD CATALOGUE ITEMS — the COD's to Collect page's own source of truth.
 *
 * OWNER BENCHMARK (Dec 2 2026, w57): "based on what I am seeing in the Square API
 * and the COD's to collect page there is only $99.76 for Robert ... $132.43 for
 * Sharuk". Those figures are exactly the ACTIVE SquareCatalogItems rows (5 of
 * them, $232.19 in total), so the sidebar badge has to be computed from the same
 * rows or it can never agree with the page. Delivery rows alone cannot decide
 * what is still outstanding: a COD taken as Cash keeps its catalogue item open
 * until the cash is processed (so it still counts), while a COD already
 * collected in Square has no active item (so it must not count) even though its
 * delivery still carries the payment. The date does not matter either — an
 * uncollected COD from a week ago is still money to collect.
 */
let _activeCodItemsCache = { at: 0, items: [] };
const _codOwnerByDeliveryIdCache = new Map();
const ACTIVE_COD_ITEMS_TTL_MS = 60000;

export const invalidateActiveCodItems = () => { _activeCodItemsCache = { at: 0, items: [] }; };

export const fetchActiveCodItems = async ({ force = false } = {}) => {
  const now = Date.now();
  if (!force && _activeCodItemsCache.at && now - _activeCodItemsCache.at < ACTIVE_COD_ITEMS_TTL_MS) {
    return _activeCodItemsCache.items;
  }
  const items = await base44.entities.SquareCatalogItems.filter({ status: 'active' });
  _activeCodItemsCache = { at: now, items: Array.isArray(items) ? items : [] };
  return _activeCodItemsCache.items;
};

/**
 * Total COD still to collect for one driver (or the whole fleet).
 * Each active catalogue item is attributed to a driver through its delivery, so
 * a driver's badge matches the items the page lists against their stops.
 *
 * @param {Object}   params
 * @param {Array}    params.items            Active SquareCatalogItems rows
 * @param {Array}    params.deliveries       Deliveries already in memory (attribution cache)
 * @param {string}   params.driverId         Selected driver ('all' = fleet)
 * @param {string}   params.driverName       Selected driver's name (id fallback)
 * @param {boolean}  params.includeAllDrivers All Drivers / Show All mode
 * @returns {Promise<number>} dollars still to collect
 */
export const computeOutstandingCodByDriver = async ({
  items = [],
  deliveries = [],
  driverId = null,
  driverName = null,
  includeAllDrivers = false,
} = {}) => {
  if (!Array.isArray(items) || items.length === 0) return 0;

  // Delivery → driver never really changes, so the attribution is kept across
  // calls; a repeat compute then costs no network at all.
  const ownerByDeliveryId = _codOwnerByDeliveryIdCache;
  // OWNER REQUEST (Dec 18 2026): "the request refund should also remove that
  // deliveries COD amount from the side bar COD's to Collect link badge total."
  // A Refund collection type does not touch the Square catalogue item (w353:
  // selecting Refund only relabels the stop card and moves no money), so the
  // item stays ACTIVE and kept counting. A delivery a driver has flagged for a
  // refund is not money to collect, so its items drop out of the badge — for a
  // single driver and for the fleet alike.
  const isRefundRequested = (d) => {
    if (!d) return false;
    if (d.cod_refund_requested === true) return true;
    const pays = Array.isArray(d.cod_payments) ? d.cod_payments : [];
    return pays.some((pm) => String(pm?.type || '').trim().toLowerCase().startsWith('refund'));
  };
  const remember = (d) => {
    if (!d?.id) return;
    ownerByDeliveryId.set(String(d.id), {
      id: String(d.driver_id || ''),
      name: String(d.driver_name || ''),
      refund: isRefundRequested(d),
      at: Date.now(),
    });
  };
  (Array.isArray(deliveries) ? deliveries : []).forEach(remember);

  // The refund flag can change on a delivery that is NOT in memory (an earlier
  // date's COD flagged from a stop card today), so an attribution cached more
  // than a minute ago is re-read instead of trusted forever. In-memory rows are
  // always the freshest source and cost no network.
  const inMemory = new Set((Array.isArray(deliveries) ? deliveries : [])
    .map((d) => String(d?.id || ''))
    .filter(Boolean));
  const _now = Date.now();
  const missing = [...new Set(items
    .map((i) => String(i?.delivery_id || ''))
    .filter((id) => {
      if (!id || inMemory.has(id)) return false;
      const cached = ownerByDeliveryId.get(id);
      return !cached || !(_now - Number(cached.at || 0) < 60000);
    }))];
  for (let i = 0; i < missing.length; i += 40) {
    try {
      const rows = await base44.entities.Delivery.filter({ id: { $in: missing.slice(i, i + 40) } }, undefined, 500);
      (rows || []).forEach(remember);
    } catch (err) {
      console.warn('[codBadge] delivery attribution lookup failed:', err?.message || String(err));
    }
  }

  const selName = String(driverName || '').trim().toLowerCase();
  const selFirst = selName.split(/\s+/)[0] || '';
  const fleet = includeAllDrivers || !driverId || driverId === 'all';
  const matchesSelection = (owner) => {
    if (fleet) return true;
    if (owner.id && String(owner.id) === String(driverId)) return true;
    const dn = String(owner.name || '').trim().toLowerCase();
    if (!dn || !selName) return false;
    return dn === selName || dn === selFirst || selName.startsWith(dn);
  };

  let total = 0;
  let unattributed = 0;
  items.forEach((item) => {
    const amount = Number(item?.amount) || (Number(item?.amount_cents) || 0) / 100;
    if (!(amount > 0)) return;
    const owner = ownerByDeliveryId.get(String(item?.delivery_id || '')) || null;
    // Refund requested: never counted, for the fleet total either.
    if (owner?.refund) return;
    if (!owner || (!owner.id && !owner.name)) {
      // No delivery to attribute it to: only the fleet total can carry it.
      if (fleet) total += amount;
      unattributed += amount;
      return;
    }
    if (matchesSelection(owner)) total += amount;
  });
  if (unattributed > 0) console.log('[codBadge] unattributed COD items $' + unattributed.toFixed(2));
  return Math.round(total * 100) / 100;
};

/**
 * Fetch fresh catalog items from the database
 * @returns {Promise<Array>} - Array of catalog items
 */
export const fetchCatalogItems = async () => {
  try {
    const response = await base44.functions.invoke('squareSyncCatalogItems', {});
    const data = response?.data || response;
    return data.items || [];
  } catch (error) {
    console.error('Failed to fetch catalog items:', error);
    return [];
  }
};