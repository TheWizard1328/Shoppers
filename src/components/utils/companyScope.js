/**
 * COMPANY SCOPE (owner request Dec 15 2026)
 *
 * "inside the Sidebar & mobile header popup menu where the City filter is, Above
 * it I need a company filter just for the App Owner."
 *
 * The company pick lives in globalFilters.selectedCompanyId (device-local, like
 * the city). Every data loader in this app scopes by CITY, so the city slice is
 * what has to narrow: this module resolves the picked company to the SET OF STORE
 * IDS it owns, and the filter-change sync intersects that set with the city's
 * stores. The dashboard, map, stop cards and patients then only ever hold that
 * company's work, which is the point of the filter.
 *
 * A company owns stores two ways — the store's own company_id, and the company's
 * store_ids list (the two records are maintained separately), so either counts.
 */
import { base44 } from '@/api/base44Client';
import React from 'react';
import { globalFilters } from './globalFilters';

const SCOPE_TTL_MS = 5 * 60 * 1000;

let _cache = { companyId: 'all', storeIds: null, at: 0 };

export const getSelectedCompanyId = () => {
  try {
    return globalFilters.getSelectedCompanyId?.() || 'all';
  } catch (_) {
    return 'all';
  }
};

const loadCompanies = async () => {
  let companies = [];
  try {
    const { offlineDB } = await import('./offlineDatabase');
    companies = await offlineDB.getAll('companies').catch(() => []);
  } catch (_) { /* fall through to the server */ }
  if (!Array.isArray(companies) || companies.length === 0) {
    companies = await base44.entities.Company.list('-created_date', 50).catch(() => []);
  }
  return companies || [];
};

const loadStores = async () => {
  try {
    const { offlineDB } = await import('./offlineDatabase');
    const rows = await offlineDB.getAll(offlineDB.STORES.STORES).catch(() => []);
    if (Array.isArray(rows) && rows.length) return rows;
  } catch (_) { /* fall through to the server */ }
  return await base44.entities.Store.list().catch(() => []);
};

/**
 * The store ids owned by the company picked in the menu, or null when no company
 * is picked (All Companies → no narrowing at all).
 */
export async function ensureCompanyStoreScope() {
  const companyId = getSelectedCompanyId();
  if (!companyId || companyId === 'all') {
    _cache = { companyId: 'all', storeIds: null, at: Date.now() };
    return null;
  }
  if (_cache.companyId === companyId && _cache.storeIds && Date.now() - _cache.at < SCOPE_TTL_MS) {
    return _cache.storeIds;
  }

  const [companies, stores] = await Promise.all([loadCompanies(), loadStores()]);
  const company = (companies || []).find((c) => String(c?.id) === String(companyId));
  const ids = new Set();
  if (company && Array.isArray(company.store_ids)) {
    company.store_ids.filter(Boolean).forEach((id) => ids.add(String(id)));
  }
  (stores || []).forEach((store) => {
    if (store && String(store.company_id || '') === String(companyId)) ids.add(String(store.id));
  });

  _cache = { companyId, storeIds: ids, at: Date.now() };
  return ids;
}

/** Drop the cache (called when the menu changes the company). */
export const invalidateCompanyStoreScope = () => {
  _cache = { companyId: 'all', storeIds: null, at: 0 };
};

/**
 * React hook for the picked company's store set.
 *
 * OWNER REPORT (Dec 15 2026): "the dashboard map and stops cards should only be
 * showing markers and cards for the selected company." Scoping the rows the sync
 * hands the UI is not enough on its own: the map's Show-All list, realtime
 * inserts and per-driver refreshes each add rows straight into state afterwards,
 * so the filter has to exist at render time too. This hook resolves the company's
 * store ids for that, and re-resolves when the pick changes.
 */
export function useCompanyStoreScope() {
  const [state, setState] = React.useState(() => ({
    companyId: getSelectedCompanyId(),
    storeIds: _cache.companyId === getSelectedCompanyId() ? _cache.storeIds : null,
  }));

  React.useEffect(() => {
    let alive = true;
    const resolve = async () => {
      const companyId = getSelectedCompanyId();
      if (companyId === 'all') {
        if (alive) setState({ companyId: 'all', storeIds: null });
        return;
      }
      let ids = null;
      try { ids = await ensureCompanyStoreScope(); } catch (_) { ids = null; }
      if (alive) setState({ companyId, storeIds: ids });
    };
    resolve();
    const onChange = () => {
      // Drop the old set immediately so the previous company's rows never paint
      // while the new company's stores are being resolved.
      setState({ companyId: getSelectedCompanyId(), storeIds: null });
      resolve();
    };
    window.addEventListener('companyChanged', onChange);
    return () => {
      alive = false;
      window.removeEventListener('companyChanged', onChange);
    };
  }, []);

  return state;
}

/**
 * Render-time company gate. Keeps a cycling marker (it belongs to the route, not
 * a store) and any row with no store at all (unattributable, so hiding it would
 * be a guess), and drops rows that belong to another company's store.
 */
export function filterDeliveriesByCompanyScope(rows, storeIds, companyId = 'all') {
  const list = Array.isArray(rows) ? rows : [];
  const companyScoped = !!companyId && companyId !== 'all';
  const storeScoped = !!storeIds && storeIds.size > 0;
  if (!companyScoped && !storeScoped) return list;
  return list.filter((delivery) => {
    if (!delivery) return false;
    // company_id is AUTHORITATIVE and every delivery carries it — cycling markers
    // included (owner report Dec 15 2026: "I am viewing WizardWorxx but the
    // cycling markers for Robert on RGistic are showing"). Markers have NO
    // store_id, so judging them by store kept them under every company; judging
    // them by company places them with the route they belong to.
    if (companyScoped && delivery.company_id) {
      return String(delivery.company_id) === String(companyId);
    }
    // No company stamp (legacy row): fall back to the store it belongs to.
    if (!storeScoped) return true;
    if (!delivery.store_id) return !delivery.is_cycling_marker;
    return storeIds.has(String(delivery.store_id));
  });
}
