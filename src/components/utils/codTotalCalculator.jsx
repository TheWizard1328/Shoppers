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
export const calculateRouteCodBalance = (deliveries = [], driverId, dateStr, driverName = null) => {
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
  if (driverId && driverId !== 'all') {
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

  let totalRequired = 0;
  let totalCollected = 0;

  relevant.forEach(d => {
    totalRequired += d.cod_total_amount_required || 0;
    (d.cod_payments || []).forEach(p => {
      if (['Debit', 'Credit', 'Cheque', 'Check'].includes(p.type)) {
        totalCollected += p.amount || 0;
      }
    });
  });

  return Math.max(0, totalRequired - totalCollected);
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