/**
 * COMPANY FILTER CONTROL (owner request Dec 19 2026)
 *
 * "once again there are pages in the app that are loading showing All Companies
 * instead of the selected single company. for example if the dashboard loads
 * correctly but I switch to the payroll page, suddenly it is displaying payroll
 * for All Companies. What I see missing for any admin with multiple companies
 * assigned or me the App Owner is the Companies filters missing on the Payroll,
 * Route metrics, Admin Metrics, Patients(Store Overview), Patients(Patient
 * Database) pages"
 *
 * The company pick has always existed in the sidebar/header menu (app owner
 * only), so every page except the dashboard had no way to change it and no way
 * to see which company it was showing. This control puts the same pick on the
 * page itself and writes the SAME shared filter, so the choice follows the user
 * everywhere: the dashboard, these pages, and the next boot.
 *
 * Who sees it: the App Owner, and any admin (or app_owner) holding more than one
 * company assignment. A single-company admin has nothing to pick between, so the
 * control stays out of their way.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { base44 } from '@/api/base44Client';
import { globalFilters } from '@/components/utils/globalFilters';
import { isAppOwner } from '@/components/utils/userRoles';

const normIds = (user) => {
  const ids = [];
  if (Array.isArray(user?.company_ids)) ids.push(...user.company_ids.filter(Boolean).map(String));
  if (user?.company_id) ids.push(String(user.company_id));
  return [...new Set(ids)];
};

/** The cached AppUser snapshot the rest of the app boots from. */
const readCachedAppUser = () => {
  try {
    for (const store of [window.sessionStorage, window.localStorage]) {
      const raw = store?.getItem('effectiveUserCache');
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      const user = parsed?.appUser || parsed?.user;
      if (user) return user;
    }
  } catch (_) { /* no persisted user yet */ }
  return null;
};

/**
 * Identity used for the access decision. A page's currentUser is sometimes the
 * platform user (no app_roles, no company assignment), so the cached AppUser is
 * merged in — the same record the scope resolver and the boot cache already use.
 */
const resolveIdentity = (currentUser) => {
  const cached = readCachedAppUser();
  if (!currentUser) return cached;
  if (!cached) return currentUser;
  return {
    ...cached,
    ...currentUser,
    app_roles: Array.isArray(currentUser.app_roles) && currentUser.app_roles.length > 0
      ? currentUser.app_roles
      : (cached.app_roles || []),
    company_ids: Array.isArray(currentUser.company_ids) && currentUser.company_ids.length > 0
      ? currentUser.company_ids
      : cached.company_ids,
    company_id: currentUser.company_id || cached.company_id,
    role: currentUser.role || cached.role,
  };
};

/** The signed-in user's OWN company assignment, read synchronously from the boot cache. */
const readAssignedCompanyIds = (currentUser) => normIds(resolveIdentity(currentUser));

const isAdminLike = (user) => {
  if (!user) return false;
  const roles = Array.isArray(user.app_roles) ? user.app_roles : [];
  return user.role === 'admin' || roles.includes('admin') || roles.includes('app_owner');
};

/**
 * Should this user get the Companies filter at all, and which companies may they
 * pick between? Returns { show, assignedIds, isOwner }.
 */
/**
 * Pure access decision (exported so it can be tested): who gets the Companies
 * filter and which companies they may pick between.
 */
export const computeCompanyFilterAccess = (user) => {
  const assignedIds = readAssignedCompanyIds(user);
  // An account holding the app_owner ROLE is treated as owner-level here even if
  // it is not the owner's own login: it already sees every company in the menu.
  const isOwner = isAppOwner(user) || (Array.isArray(user?.app_roles) && user.app_roles.includes('app_owner'));
  const show = isOwner || (isAdminLike(user) && assignedIds.length > 1);
  return { show, assignedIds, isOwner };
};

export const useCompanyFilterAccess = (currentUser) => {
  const [bootUser, setBootUser] = useState(null);
  useEffect(() => {
    if (currentUser) { setBootUser(null); return; }
    let alive = true;
    (async () => {
      try {
        const { getEffectiveUser } = await import('@/components/utils/auth');
        const user = await getEffectiveUser();
        if (alive) setBootUser(user || null);
      } catch (_) { /* the control simply stays hidden */ }
    })();
    return () => { alive = false; };
  }, [currentUser?.id]);

  const user = resolveIdentity(currentUser || bootUser);
  const access = useMemo(
    () => computeCompanyFilterAccess(user),
    [user?.id, user?.role, user?.company_id, JSON.stringify(user?.company_ids || []), JSON.stringify(user?.app_roles || [])]
  );
  return { ...access, user };
};

/**
 * The Companies pick, styled to sit in a page's existing filter bar.
 * Renders nothing unless the user may actually switch companies.
 */
export default function CompanyFilterSelect({ currentUser, className = '', triggerClassName = '' }) {
  const { show, assignedIds, isOwner } = useCompanyFilterAccess(currentUser);
  const [companies, setCompanies] = useState([]);
  const [selected, setSelected] = useState(() => (globalFilters.getSelectedCompanyId ? globalFilters.getSelectedCompanyId() : 'all'));

  useEffect(() => {
    if (!show) { setCompanies([]); return () => {}; }
    let cancelled = false;
    (async () => {
      try {
        let rows = [];
        try {
          const { offlineDB } = await import('@/components/utils/offlineDatabase');
          rows = await offlineDB.getAll('companies').catch(() => []);
        } catch (_) { /* fall through to the server */ }
        if (!Array.isArray(rows) || rows.length === 0) {
          rows = await base44.entities.Company.list('-created_date', 50).catch(() => []);
        }
        if (cancelled) return;
        const allowed = isOwner ? null : new Set(assignedIds);
        setCompanies((rows || [])
          .filter((c) => c && c.name && c.status !== 'inactive' && (!allowed || allowed.has(String(c.id))))
          .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))));
      } catch (_) { /* the control simply stays empty */ }
    })();
    return () => { cancelled = true; };
  }, [show, isOwner, assignedIds.join(',')]);

  useEffect(() => {
    const sync = () => setSelected(globalFilters.getSelectedCompanyId ? globalFilters.getSelectedCompanyId() : 'all');
    window.addEventListener('companyChanged', sync);
    window.addEventListener('globalFiltersChanged', sync);
    return () => {
      window.removeEventListener('companyChanged', sync);
      window.removeEventListener('globalFiltersChanged', sync);
    };
  }, []);

  const handleChange = async (next) => {
    const value = next || 'all';
    if (value === selected) return;
    setSelected(value);
    try { globalFilters.updateFilters({ selectedCompanyId: value }); } catch (_) {}
    try {
      const { invalidateCompanyStoreScope } = await import('@/components/utils/companyScope');
      invalidateCompanyStoreScope();
    } catch (_) {}
    // The same event the sidebar menu fires, so every page and the dashboard
    // re-resolve the company's store set instead of keeping the old one.
    try { window.dispatchEvent(new CustomEvent('companyChanged', { detail: { companyId: value } })); } catch (_) {}
  };

  if (!show) return null;

  const options = [{ value: 'all', label: 'All Companies' }, ...companies.map((c) => ({ value: String(c.id), label: c.name }))];
  const currentLabel = options.find((o) => o.value === String(selected))?.label || 'All Companies';

  return (
    <Select value={String(selected || 'all')} onValueChange={handleChange}>
      <SelectTrigger className={`${triggerClassName || 'w-[7rem] sm:w-[8rem] md:w-[140px]'} ${className}`} title="Show one company">
        {/* OWNER RULE (Dec 19 2026): "remove the building icon in all of the
            company filters." The label alone names the pick. */}
        <span className="flex items-center gap-1.5 truncate">
          <SelectValue placeholder="All Companies">{currentLabel}</SelectValue>
        </span>
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
