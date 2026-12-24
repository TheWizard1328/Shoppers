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
import { isDemoModeActiveSync } from './demoModeFlag';

const SCOPE_TTL_MS = 5 * 60 * 1000;

// ── SYNCHRONOUS BOOT SCOPE (owner report Dec 18 2026) ────────────────────────
// "when the app loads or refreshes we need to make sure that the app is loading
// correctly the correct data for the selected company." Resolving the picked
// company's stores needs IndexedDB (and a server fallback), so it is async — which
// left the FIRST paint with no store set at all. Rows that carry a company stamp
// were still judged correctly, but legacy rows (and cycling markers before they
// were stamped) had nothing to be judged against and were kept, i.e. the first
// thing on screen was every company. The resolved set is now mirrored into
// localStorage and re-hydrated at module load, so the very first render already
// knows the picked company's stores. The async resolve still runs and replaces it.
const SCOPE_STORE_KEY = 'rx_company_store_scope_v1';

const readPersistedScope = () => {
  // DEMO MODE (Dec 23 2026): a real company's store ids must never be the boot
  // scope while demo is on — they would filter every demo row out on the first frame.
  if (isDemoModeActiveSync()) return null;
  try {
    const raw = localStorage.getItem(SCOPE_STORE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.key || !Array.isArray(parsed.store_ids)) return null;
    return { key: String(parsed.key), storeIds: new Set(parsed.store_ids.map(String)), at: Number(parsed.at) || 0 };
  } catch (_) { return null; }
};

const writePersistedScope = (key, storeIds) => {
  try {
    localStorage.setItem(SCOPE_STORE_KEY, JSON.stringify({ key, store_ids: [...storeIds], at: Date.now() }));
  } catch (_) { /* a full quota must never break the filter */ }
};

let _cache = readPersistedScope() || { key: 'all', storeIds: null, at: 0 };

// ── THE DEMO COMPANY (owner report Dec 23 2026) ──────────────────────────────
// "I see it is showing up as RGistics data because likely the Demo Data has no
// Company ID's. We need to make sure that the Demo Data uses a Demo Company ID to
// separate it from the company data that is already in the system."
//
// Generated demo rows are now stamped with the id of the single DemoCompany row,
// and company_id is AUTHORITATIVE in filterDeliveriesByCompanyScope, so the scope
// itself has to become the demo company while demo is on. The owner's menu pick
// and the signed-in user's real assignment both point at real companies (RGistics)
// and must be ignored here, or the demo would be scoped to real store ids and every
// demo row would be dropped. Resolved once from the (already demo-swapped) company
// list; null means "no narrowing", which is the safe answer before a dataset exists.
let _demoCompanyIds = null;

// ── ACTIVE USER COMPANY ASSIGNMENT (owner directive Dec 15 2026) ─────────────
// "I need the entire app to respect the active user's company assignment or the
// company selection the App Owner has selected."
//
// The app owner's menu pick wins when one is set (he is the only account that
// sees that filter); otherwise the signed-in user's OWN company assignment
// (AppUser.company_ids, or the legacy single company_id) is the scope, and an
// account with no assignment is unscoped exactly as before. UserProvider
// registers the user here on every change, so non-React code (the filter sync)
// and the render gates read the same answer.
let _activeUserCompanyIds = null; // Set<string> | null
let _activeUserId = null;

export const setActiveUserCompanyScope = (user) => {
  const nextUserId = user?.id || null;
  const ids = [];
  if (Array.isArray(user?.company_ids)) ids.push(...user.company_ids.filter(Boolean));
  if (user?.company_id) ids.push(user.company_id);
  const previousKey = _scopeKey(_activeUserCompanyIds);
  _activeUserCompanyIds = ids.length ? new Set(ids.map(String)) : null;
  const nextKey = _scopeKey(_activeUserCompanyIds);
  if (nextUserId !== _activeUserId || previousKey !== nextKey) {
    _activeUserId = nextUserId;
    _cache = { key: 'all', storeIds: null, at: 0 }; // never inherit the last user's set
    // The provider resolved a scope that differs from the boot guess: let every
    // hook (pages, dashboard, map) re-resolve instead of keeping a stale set.
    try { window.dispatchEvent(new CustomEvent('companyScopeChanged')); } catch (_) {}
  }
};

const readPersistedCompanyIds = () => {
  try {
    for (const store of [window.sessionStorage, window.localStorage]) {
      const raw = store?.getItem('effectiveUserCache');
      if (!raw) continue;
      const user = JSON.parse(raw)?.user;
      if (!user) continue;
      // Same identity guard auth.js applies: id must equal user_id, otherwise the
      // snapshot belongs to someone else and must not scope this session.
      if (user.id && user.user_id && String(user.id) !== String(user.user_id)) continue;
      const ids = [];
      if (Array.isArray(user.company_ids)) ids.push(...user.company_ids.filter(Boolean));
      if (user.company_id) ids.push(user.company_id);
      if (ids.length > 0) return new Set(ids.map(String));
    }
  } catch (_) { /* no persisted user yet */ }
  return null;
};

/** The company ids the app must show: the owner's pick, else the user's own. */
export const getEffectiveCompanyIds = () => {
  // Demo mode: the demo company is the only company that exists. Never fall through
  // to the real pick or the real user assignment (see _demoCompanyIds above).
  if (isDemoModeActiveSync()) {
    return _demoCompanyIds && _demoCompanyIds.length ? new Set(_demoCompanyIds.map(String)) : null;
  }
  const selected = getSelectedCompanyId();
  if (selected && selected !== 'all') return new Set([String(selected)]);
  if (_activeUserCompanyIds) return _activeUserCompanyIds;
  // BOOT ORDER (owner report Dec 15 2026: "Riyaz is still seeing data for Wizard
  // Worxx"). UserProvider registers the signed-in user in an EFFECT, and React runs
  // child effects before parent ones, so Layout's first data load asked for the
  // scope before it was registered, got null, and loaded EVERY company. The
  // persisted effective user is readable synchronously, so the first sync is
  // already company-scoped.
  const persisted = readPersistedCompanyIds();
  if (persisted) _activeUserCompanyIds = persisted;
  return _activeUserCompanyIds;
};

const _scopeKey = (ids) => (ids && ids.size ? [...ids].sort().join(',') : 'all');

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
 * Demo scope: the generated DemoCompany and the demo stores it owns.
 *
 * Reads go through the demo-swapped entity map, so `Company` here IS DemoCompany
 * and `Store` IS DemoStore — the same rows the demo dashboard shows. Nothing is
 * persisted to localStorage: a regenerated dataset has new store ids, and a stale
 * demo scope would blank the map until the next reload.
 */
const ensureDemoCompanyStoreScope = async () => {
  const key = 'demo';
  if (_cache.key === key && Date.now() - _cache.at < SCOPE_TTL_MS) return _cache.storeIds;

  const [companies, stores] = await Promise.all([loadCompanies(), loadStores()]);
  const demoCompanies = (companies || []).filter((company) => company && company.is_demo !== false);
  _demoCompanyIds = demoCompanies.map((company) => String(company.id));
  const companyIds = new Set(_demoCompanyIds);

  const ids = new Set();
  demoCompanies.forEach((company) => {
    if (Array.isArray(company.store_ids)) company.store_ids.filter(Boolean).forEach((id) => ids.add(String(id)));
  });
  (stores || []).forEach((store) => {
    if (store && companyIds.has(String(store.company_id || ''))) ids.add(String(store.id));
  });

  // Empty means "no demo dataset yet" — unscoped, never an empty scope that would
  // hide everything the moment demo mode is switched on.
  _cache = { key, storeIds: ids.size ? ids : null, at: Date.now() };
  return _cache.storeIds;
};

/**
 * The store ids owned by the company picked in the menu, or null when no company
 * is picked (All Companies → no narrowing at all).
 */
export async function ensureCompanyStoreScope() {
  if (isDemoModeActiveSync()) return ensureDemoCompanyStoreScope();
  const companyIds = getEffectiveCompanyIds();
  const key = _scopeKey(companyIds);
  if (!companyIds || companyIds.size === 0) {
    _cache = { key: 'all', storeIds: null, at: Date.now() };
    return null;
  }
  if (_cache.key === key && _cache.storeIds && Date.now() - _cache.at < SCOPE_TTL_MS) {
    return _cache.storeIds;
  }

  const [companies, stores] = await Promise.all([loadCompanies(), loadStores()]);
  const ids = new Set();
  (companies || []).forEach((company) => {
    if (!company || !companyIds.has(String(company.id))) return;
    if (Array.isArray(company.store_ids)) company.store_ids.filter(Boolean).forEach((id) => ids.add(String(id)));
  });
  (stores || []).forEach((store) => {
    if (store && companyIds.has(String(store.company_id || ''))) ids.add(String(store.id));
  });

  _cache = { key, storeIds: ids, at: Date.now() };
  writePersistedScope(key, ids);
  return ids;
}

/** Drop the cache (called when the menu changes the company). */
export const invalidateCompanyStoreScope = () => {
  _cache = { key: 'all', storeIds: null, at: 0 };
  _demoCompanyIds = null;
  try { localStorage.removeItem(SCOPE_STORE_KEY); } catch (_) {}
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
/**
 * Row-level company gate for records that carry their own company stamp (stores,
 * app users, payroll). Unattributable rows are KEPT — hiding a record on a guess
 * is worse than showing it — so this never empties a page that has no company data.
 */
// ── COMPANY PRIMARY CONTACT (owner directive Dec 15 2026) ────────────────────
// "If an Admin is also the Company Primary contact then that user should be
// seeing the total payroll for all of that companies drivers on the Sidebar
// Payroll link badge. This should also be used for the Routes link badge too."
//
// The primary contact is whoever the Company record names: contact_email (or
// support_email) matching the signed-in account's email, or contact_name matching
// their full name. Emails are compared case-insensitively, and a field that has the
// phone number glued onto the address ("the.wizard@live.ca7802361542") still matches
// the clean address because the company value is checked as a prefix too.
const _normEmail = (value) => String(value || '').trim().toLowerCase();
const _normName = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');

export const isCompanyPrimaryContactUser = (user, company) => {
  if (!user || !company) return false;
  const userEmail = _normEmail(user.email);
  const userName = _normName(user.full_name || user.user_name || user.name);
  const companyEmails = [_normEmail(company.contact_email), _normEmail(company.support_email)].filter(Boolean);
  if (userEmail.includes('@')) {
    if (companyEmails.some((email) => email === userEmail)) return true;
    if (companyEmails.some((email) => email.startsWith(userEmail))) return true;
  }
  const contactName = _normName(company.contact_name);
  if (userName && contactName && userName === contactName) return true;
  return false;
};

let _primaryContactCache = { userId: null, ids: null, at: 0 };

/**
 * The companies this user is the PRIMARY CONTACT of (and only companies they are
 * attached to). Returns null when they are not a primary contact anywhere, which
 * keeps every existing badge behaviour untouched.
 */
export async function ensurePrimaryContactCompanyIds(user) {
  if (!user || !user.id) return null;
  const now = Date.now();
  if (_primaryContactCache.userId === user.id && now - _primaryContactCache.at < SCOPE_TTL_MS) {
    return _primaryContactCache.ids;
  }
  let ids = null;
  try {
    const [companies, assigned] = await Promise.all([loadCompanies(), Promise.resolve(getEffectiveCompanyIds())]);
    const found = new Set();
    (companies || []).forEach((company) => {
      if (!company) return;
      if (assigned && assigned.size > 0 && !assigned.has(String(company.id))) return;
      if (isCompanyPrimaryContactUser(user, company)) found.add(String(company.id));
    });
    ids = found.size > 0 ? found : null;
  } catch (_) {
    ids = null;
  }
  _primaryContactCache = { userId: user.id, ids, at: now };
  return ids;
}

/** React wrapper for the two sidebar badges. */
export function usePrimaryContactCompanies(user) {
  const [companyIds, setCompanyIds] = React.useState(() => null);
  React.useEffect(() => {
    let alive = true;
    if (!user?.id) {
      setCompanyIds(null);
      return () => { alive = false; };
    }
    ensurePrimaryContactCompanyIds(user).then((ids) => { if (alive) setCompanyIds(ids); }).catch(() => {});
    const onChange = () => {
      _primaryContactCache = { userId: null, ids: null, at: 0 };
      ensurePrimaryContactCompanyIds(user).then((ids) => { if (alive) setCompanyIds(ids); }).catch(() => {});
    };
    window.addEventListener('companyChanged', onChange);
    window.addEventListener('companyScopeChanged', onChange);
    return () => {
      alive = false;
      window.removeEventListener('companyChanged', onChange);
      window.removeEventListener('companyScopeChanged', onChange);
    };
  }, [user?.id, user?.email, user?.company_id, JSON.stringify(user?.company_ids || [])]);
  return companyIds;
}

export function rowMatchesCompany(row, companyIds, field = 'company_id') {
  if (!companyIds || companyIds.size === 0) return true;
  if (!row) return false;
  const single = row[field];
  if (single) return companyIds.has(String(single));
  if (Array.isArray(row.company_ids) && row.company_ids.length > 0) {
    return row.company_ids.some((id) => companyIds.has(String(id)));
  }
  return true;
}

export function filterRowsByCompany(rows, companyIds, field = 'company_id') {
  const list = Array.isArray(rows) ? rows : [];
  if (!companyIds || companyIds.size === 0) return list;
  return list.filter((row) => rowMatchesCompany(row, companyIds, field));
}

/**
 * COMPANY SCOPE FOR A WHOLE PAYLOAD (owner report Dec 19 2026)
 *
 * "if the dashboard loads correctly but I switch to the payroll page, suddenly it
 * is displaying payroll for All Companies." The payroll/metrics payload arrives
 * for the whole CITY, and a company's stores sit inside that city, so the city
 * filter cannot separate two companies. This narrows every list in the payload:
 *   • deliveries and payroll rows by their own company stamp (authoritative),
 *   • rows with no stamp by the company's store set,
 *   • stores by id, and app users/drivers by their company assignment.
 * A null/empty scope returns the payload untouched, so an unscoped user (one
 * company, or All Companies picked) sees exactly what they saw before.
 */
export function scopePayrollDataToCompany(data, storeIds, companyIds) {
  if (!data) return data;
  const storeSet = storeIds && storeIds.size > 0 ? storeIds : null;
  const companySet = companyIds && companyIds.size > 0 ? companyIds : null;
  if (!storeSet && !companySet) return data;
  const keepDelivery = (d) => {
    if (!d) return false;
    if (companySet && d.company_id) return companySet.has(String(d.company_id));
    return !storeSet || !d.store_id || storeSet.has(String(d.store_id));
  };
  const keepRecord = (r) => {
    if (!r) return false;
    if (r.company_id) return !companySet || companySet.has(String(r.company_id));
    return true;
  };
  const keepStore = (st) => !storeSet || !st?.id || storeSet.has(String(st.id));
  return {
    ...data,
    deliveries: (data.deliveries || []).filter(keepDelivery),
    payrollRecords: (data.payrollRecords || []).filter(keepRecord),
    stores: (data.stores || []).filter(keepStore),
    appUsers: filterRowsByCompany(data.appUsers || [], companySet),
    drivers: filterRowsByCompany(data.drivers || [], companySet),
  };
}

export function useCompanyStoreScope() {
  const [state, setState] = React.useState(() => ({
    companyId: getSelectedCompanyId(),
    companyIds: getEffectiveCompanyIds(),
    storeIds: _cache.key === _scopeKey(getEffectiveCompanyIds()) ? _cache.storeIds : null,
  }));

  React.useEffect(() => {
    let alive = true;
    const resolve = async () => {
      const companyId = getSelectedCompanyId();
      const companyIds = getEffectiveCompanyIds();
      if (!companyIds || companyIds.size === 0) {
        if (alive) setState({ companyId, companyIds: null, storeIds: null });
        return;
      }
      let ids = null;
      try { ids = await ensureCompanyStoreScope(); } catch (_) { ids = null; }
      if (alive) setState({ companyId, companyIds, storeIds: ids });
    };
    resolve();
    const onChange = () => {
      // Drop the old set immediately so the previous company's rows never paint
      // while the new company's stores are being resolved.
      setState({ companyId: getSelectedCompanyId(), companyIds: getEffectiveCompanyIds(), storeIds: null });
      resolve();
    };
    window.addEventListener('companyChanged', onChange);
    window.addEventListener('companyScopeChanged', onChange);
    return () => {
      alive = false;
      window.removeEventListener('companyChanged', onChange);
      window.removeEventListener('companyScopeChanged', onChange);
    };
  }, []);

  return state;
}

/**
 * Render-time company gate. Keeps a cycling marker (it belongs to the route, not
 * a store) and any row with no store at all (unattributable, so hiding it would
 * be a guess), and drops rows that belong to another company's store.
 */
export function filterDeliveriesByCompanyScope(rows, storeIds, companyScope = null) {
  const list = Array.isArray(rows) ? rows : [];
  // companyScope accepts the effective company SET, a single id, or 'all'/null.
  const companyIds = companyScope instanceof Set
    ? companyScope
    : (companyScope && companyScope !== 'all' ? new Set([String(companyScope)]) : null);
  const companyScoped = !!companyIds && companyIds.size > 0;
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
      return companyIds.has(String(delivery.company_id));
    }
    // No company stamp (legacy row): fall back to the store it belongs to.
    // A company IS picked but its store set has not resolved yet (first frame on a
    // fresh origin): an unstamped row cannot be attributed, and KEEPING it is what
    // put another company's work on screen. Drop it for that moment — the store set
    // resolves in the same tick from the mirrored copy (or a second later from IDB)
    // and the row returns if it belongs to the pick.
    if (!storeScoped) return false;
    if (!delivery.store_id) return !delivery.is_cycling_marker;
    return storeIds.has(String(delivery.store_id));
  });
}
