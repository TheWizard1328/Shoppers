/**
 * CompanyDataTab.jsx
 * Admin Companies tab: which entities belong to each company.
 *
 * Nov 8 2026 (owner request):
 * 1. "Backfill Company IDs" runs a server-side backfill (backfillCompanyIds) that
 *    stamps every blank company_id on Store / Delivery / Payroll / AppUser with the
 *    single company's real record id, then reloads the counts.
 * 2. "Refresh" reloads the counts from IndexedDB first (fast, no rate limit) and
 *    falls back to paced server reads when IDB has nothing.
 * 3. Counts are no longer truncated: the old code read only the newest 500
 *    deliveries, which is why the totals disagreed with reality.
 */
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { base44 } from '@/api/base44Client';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Loader2, Building2, Users, Package, MapPin, HeartPulse, DollarSign, RefreshCw, DatabaseZap } from 'lucide-react';
import { offlineDB } from '@/components/utils/offlineDatabase';
import { LOGISTICS_COMPANY_ID } from '@/components/utils/deliveryIdentity';

// A blank stamp is NOT RGistics any more: payroll blanks are already mapped to
// RGistics by PAYROLL_COMPANY_ID below, and stores/patients/deliveries are stamped
// on the server (15 stores, all stamped). This bucket is now only for records that
// genuinely carry no company, so it must not be labelled as a real company.
const UNASSIGNED_LABEL = 'No company ID (unassigned)';
// Payroll records ALWAYS belong to the logistics company: every payroll write
// falls back to LOGISTICS_COMPANY_ID (RGistics). A blank company_id on a
// Payroll row is therefore never "unassigned" — it is RGistics. Counting those
// blanks in a separate "(default)" bucket is what split the Payrolls number
// into 30 + 118 instead of one RGistics total (owner report Dec 12 2026).
const PAYROLL_COMPANY_ID = LOGISTICS_COMPANY_ID;
const PAGE = 500;
const MAX_PAGES = 60; // hard stop: 30k records per entity

// entity key → { server entity name, IDB store }
const SOURCES = {
  appUsers: { entity: 'AppUser', store: 'app_users' },
  deliveries: { entity: 'Delivery', store: 'deliveries' },
  stores: { entity: 'Store', store: 'stores' },
  patients: { entity: 'Patient', store: 'patients' },
  payrolls: { entity: 'Payroll', store: 'payroll' },
  interStores: { entity: 'InterStoreLocation', store: 'inter_store_locations' },
};

// Patient has no company_id field at all (verified Nov 8 2026), so those records
// were all landing in the "(default)" bucket and inflating it by the entire
// patient table. Patients inherit their store's company instead.
// A record can belong to MORE THAN ONE company: AppUser carries company_ids
// (every company it belongs to) alongside the primary company_id. Counting only
// the primary id hid shared records entirely from the other company — 28 app
// users with one of them on both companies read as 28 / 0 instead of 28 / 1
// (owner report Dec 14 2026). Every company a record belongs to gets a count.
const companyKeysFor = (r) => {
  const keys = [];
  const add = (value) => {
    const id = value ? String(value).trim() : '';
    if (id && !keys.includes(id)) keys.push(id);
  };
  add(r?.company_id);
  if (Array.isArray(r?.company_ids)) r.company_ids.forEach(add);
  return keys;
};

const buildCounts = (records, resolveFallback) => {
  const map = {};
  (records || []).forEach((r) => {
    const keys = companyKeysFor(r);
    if (!keys.length) {
      const fallback = resolveFallback ? String(resolveFallback(r) || '').trim() : '';
      keys.push(fallback || 'default');
    }
    keys.forEach((key) => { map[key] = (map[key] || 0) + 1; });
  });
  return map;
};

export default function CompanyDataTab({ refreshSignal = 0 }) {
  const [companies, setCompanies] = useState([]);
  const [counts, setCounts] = useState({});
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [source, setSource] = useState('server');
  const [backfill, setBackfill] = useState(null); // { running, log[], summary }
  const [backfillError, setBackfillError] = useState('');

  // Read one entity, IDB first (unless we are doing an explicit server reconcile).
  //
  // OWNER REPORT (Dec 23 2026): "we need to fix the Refresh button on the Admin
  // Utilities Data - Companies page. it is not updating the data on the page, or it
  // may not be updating the IDB on each device correctly. The Desktop(PWA) still
  // shows the 20 Stores and 321 patients with no Company ID's."
  // Refresh called load({ preferIdb: true }) — the SAME thing the mount does — so on
  // any device whose cache already held rows it re-read that same cache and the
  // numbers could never change. `complete` marks a server read that ran to the end
  // of the table (a short or empty page), which is what makes a reconcile safe.
  const readEntity = useCallback(async (key, preferIdb) => {
    const cfg = SOURCES[key];
    if (preferIdb) {
      try {
        const rows = await offlineDB.getAll(cfg.store);
        if (Array.isArray(rows) && rows.length) return { rows, from: 'idb', complete: false };
      } catch {
        /* fall through to server */
      }
    }
    const rows = [];
    let complete = false;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      let chunk;
      try {
        chunk = await base44.entities[cfg.entity].list('-created_date', PAGE, page * PAGE);
      } catch {
        // A failed page is NOT an empty table: never let a transient error look
        // like "the server has no rows" and prune the cache against it.
        return { rows, from: 'server', complete: false };
      }
      if (!Array.isArray(chunk)) return { rows, from: 'server', complete: false };
      if (chunk.length === 0) { complete = true; break; }
      rows.push(...chunk);
      if (chunk.length < PAGE) { complete = true; break; }
    }
    return { rows, from: 'server', complete };
  }, []);

  // Write the server's answer back into this device's cache so every other reader
  // on the device (and the next visit to this page) sees the same truth. Only the
  // small reference tables are rewritten: deliveries and patients are tens of
  // thousands of rows and their caches are the sync's job, not a button's.
  const WRITE_BACK = new Set(['stores', 'appUsers', 'interStores', 'payrolls']);
  const reconcileCache = useCallback(async (key, rows) => {
    const cfg = SOURCES[key];
    if (!cfg || !WRITE_BACK.has(key) || !Array.isArray(rows)) return 0;
    try {
      // Upsert first, then drop local rows the server no longer has, so a deleted
      // store cannot keep counting itself under "no company".
      for (let i = 0; i < rows.length; i += 400) {
        await offlineDB.bulkSave(cfg.store, rows.slice(i, i + 400));
      }
      const live = new Set(rows.map((r) => String(r?.id || '')).filter(Boolean));
      const local = await offlineDB.getAll(cfg.store).catch(() => []);
      const stale = (Array.isArray(local) ? local : []).filter((r) => r?.id && !r.is_demo && !live.has(String(r.id)));
      for (const row of stale) {
        await offlineDB.deleteRecord(cfg.store, row.id).catch(() => {});
      }
      return rows.length;
    } catch {
      return 0;
    }
  }, []);

  // After a server backfill the local cache can still hold old rows with no
  // company_id (that is what made the tab show "3 deliveries" while the server
  // reported zero). Stamp the local copies so the IDB-sourced counts agree.
  const healLocalCache = useCallback(async (companyId) => {
    if (!companyId) return 0;
    let healed = 0;
    for (const [key, cfg] of Object.entries(SOURCES)) {
      if (key === 'patients') continue; // no company_id field on Patient
      try {
        const rows = await offlineDB.getAll(cfg.store);
        if (!Array.isArray(rows) || !rows.length) continue;
        const blanks = rows.filter((r) => !r?.company_id || !String(r.company_id).trim());
        if (!blanks.length) continue;
        await offlineDB.bulkSave(cfg.store, blanks.map((r) => ({ ...r, company_id: companyId })));
        healed += blanks.length;
      } catch {
        /* cache heal is best-effort */
      }
    }
    return healed;
  }, []);

  const load = useCallback(async ({ preferIdb, writeBack = false }) => {
    const keys = Object.keys(SOURCES);
    const [companyList, ...reads] = await Promise.all([
      preferIdb
        ? offlineDB.getAll('companies').catch(() => []).then((r) => (r?.length ? r : base44.entities.Company.list('-created_date', 50).catch(() => [])))
        : base44.entities.Company.list('-created_date', 50).catch(() => []),
      // Payroll is a small table (one page) and is the one entity whose blanks
      // were reported as a phantom company, so it is always counted from the
      // server — a stale cached copy can no longer split or inflate the total.
      // AppUser is read live for the same reason: its company_ids (the shared
      // companies) change after the cached copy was written, and a stale copy
      // hides a shared user from the second company.
      ...keys.map((k) => readEntity(k, k === 'payrolls' || k === 'appUsers' ? false : preferIdb)),
    ]);

    // store_id → company_id, used to attribute records that cannot hold the field.
    // A company owns its stores two ways — the store's own company_id and the
    // company's store_ids list — and the two records are maintained separately, so
    // a store stamped only on the company side must still count for that company
    // instead of falling into the "no company" bucket with its patients.
    const storeCompany = {};
    const storeRows = reads[keys.indexOf('stores')]?.rows || [];
    storeRows.forEach((st) => { if (st?.id && st?.company_id) storeCompany[st.id] = String(st.company_id).trim(); });
    const companyRows = Array.isArray(companyList) ? companyList : [];
    companyRows.forEach((c) => {
      (Array.isArray(c?.store_ids) ? c.store_ids : []).forEach((sid) => {
        const id = sid ? String(sid).trim() : '';
        if (id && !storeCompany[id]) storeCompany[id] = String(c.id).trim();
      });
    });
    const viaStore = (r) => (r?.store_id ? storeCompany[r.store_id] || '' : '');

    const next = {};
    let anyIdb = false;
    keys.forEach((k, i) => {
      const fallback = k === 'patients' ? viaStore : k === 'payrolls' ? () => PAYROLL_COMPANY_ID : null;
      next[k] = buildCounts(reads[i]?.rows, fallback);
      if (reads[i]?.from === 'idb') anyIdb = true;
    });
    setCounts(next);
    setCompanies(Array.isArray(companyList) ? companyList : []);
    setSource(anyIdb ? 'IndexedDB' : 'server');

    if (writeBack) {
      // Repair this device's cache from the authoritative read, small tables only.
      await Promise.all(keys.map((k, i) => (
        reads[i]?.from === 'server' && reads[i]?.complete ? reconcileCache(k, reads[i].rows) : Promise.resolve(0)
      )));
    }
  }, [readEntity, reconcileCache]);

  // Stamp blank company_id on cached Payroll rows with RGistics. The server has
  // no blanks, so a blank cached copy is always stale — healing it keeps the
  // local mirror honest for every other reader of the payroll store.
  const healPayrollCache = useCallback(async () => {
    try {
      const rows = await offlineDB.getAll(SOURCES.payrolls.store);
      if (!Array.isArray(rows) || !rows.length) return;
      const blanks = rows.filter((r) => !r?.company_id || !String(r.company_id).trim());
      if (!blanks.length) return;
      await offlineDB.bulkSave(SOURCES.payrolls.store, blanks.map((r) => ({ ...r, company_id: PAYROLL_COMPANY_ID })));
    } catch {
      /* cache heal is best-effort */
    }
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        await healPayrollCache();
        await load({ preferIdb: true });
      } catch (err) {
        console.error('CompanyDataTab load error:', err);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [load, healPayrollCache]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      // Server reconcile + cache repair. Reading the cache again (the old
      // behaviour) could never change the numbers, which is exactly what he saw.
      await load({ preferIdb: false, writeBack: true });
    } finally {
      setRefreshing(false);
    }
  };

  // The page header's Refresh must reach this tab too: it lives in its own state,
  // so a parent re-render alone left the counts untouched.
  const lastSignalRef = useRef(0);
  useEffect(() => {
    if (!refreshSignal) return;
    if (lastSignalRef.current === refreshSignal) return;
    lastSignalRef.current = refreshSignal;
    handleRefresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshSignal]);

  const handleBackfill = async () => {
    setBackfillError('');
    setBackfill({ running: true, log: [], summary: null });
    const log = [];
    let companyId = '';
    const push = (line) => {
      log.push(line);
      setBackfill({ running: true, log: [...log], summary: null });
    };
    try {
      for (let pass = 1; pass <= 12; pass += 1) {
        const res = await base44.functions.invoke('backfillCompanyIds', {});
        const data = res?.data || res;
        if (data?.error) throw new Error(data.error);
        if (data?.company_id) companyId = data.company_id;
        const parts = Object.entries(data?.results || {}).map(([name, r]) => `${name}: ${r.updated} updated${r.remaining ? `, ${r.remaining} left` : ''}`);
        push(`Pass ${pass} — ${data?.company_name || 'company'} — ${parts.join(' | ')}`);
        if (data?.done) {
          setBackfill({
            running: false,
            log: [...log],
            summary: `Done. ${data?.updated_this_run ?? 0} records stamped with ${data?.company_name || 'the company'} on this pass.`,
          });
          break;
        }
        if (pass === 12) {
          push('Stopped after 12 passes — press Backfill again to continue.');
          setBackfill({ running: false, log: [...log], summary: 'More blanks remain. Press Backfill again.' });
        }
      }
      // Reconcile from the server, then stamp the same rows in the local cache so
      // a later IDB refresh does not resurrect them as blanks.
      await load({ preferIdb: false });
      const healed = await healLocalCache(companyId);
      if (healed) push(`Local cache healed: ${healed} cached record(s) stamped.`);
    } catch (err) {
      setBackfillError(err?.message || 'Backfill failed');
      setBackfill((b) => ({ running: false, log: b?.log || [], summary: null }));
    }
  };

  // Rows: default (blank) + real companies + orphaned ids
  const rows = useMemo(() => {
    const realIds = new Set(companies.map((c) => c.id));
    const allKeys = new Set(Object.values(counts).flatMap((m) => Object.keys(m)));
    const result = [];

    const hasDefaultRecords = Object.values(counts).some((m) => m['default'] > 0);
    if (hasDefaultRecords) result.push({ id: 'default', name: UNASSIGNED_LABEL, isDefault: true });

    companies.forEach((c) => result.push({ id: c.id, name: c.name, isDefault: false, company: c }));

    allKeys.forEach((key) => {
      if (key !== 'default' && !realIds.has(key)) {
        result.push({ id: key, name: `Unknown (${key.substring(0, 8)}…)`, isDefault: false, isOrphaned: true });
      }
    });
    return result;
  }, [companies, counts]);

  const getCount = (entity, companyId) => counts[entity]?.[companyId] ?? 0;

  const statDefs = [
    { key: 'stores', label: 'Stores', Icon: MapPin, color: 'text-emerald-600 dark:text-emerald-400' },
    { key: 'patients', label: 'Patients', Icon: HeartPulse, color: 'text-blue-600 dark:text-blue-400' },
    { key: 'appUsers', label: 'App Users', Icon: Users, color: 'text-purple-600 dark:text-purple-400' },
    { key: 'deliveries', label: 'Deliveries', Icon: Package, color: 'text-orange-600 dark:text-orange-400' },
    { key: 'payrolls', label: 'Payrolls', Icon: DollarSign, color: 'text-yellow-600 dark:text-yellow-400' },
    { key: 'interStores', label: 'ISP Locations', Icon: Building2, color: 'text-slate-600 dark:text-slate-400' },
  ];

  if (loading) {
    return (
      <div className="flex justify-center items-center h-40">
        <Loader2 className="w-8 h-8 animate-spin text-emerald-500 dark:text-emerald-400" />
        <span className="ml-3 text-slate-600 dark:text-slate-400">Loading company data...</span>
      </div>
    );
  }

  const blankTotal = statDefs.reduce((sum, s) => sum + getCount(s.key, 'default'), 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={handleRefresh} disabled={refreshing || backfill?.running} className="gap-2">
          <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} /> Refresh
        </Button>
        <Button size="sm" onClick={handleBackfill} disabled={backfill?.running} className="gap-2 bg-emerald-600 hover:bg-emerald-500 text-white">
          {backfill?.running ? <Loader2 className="w-4 h-4 animate-spin" /> : <DatabaseZap className="w-4 h-4" />}
          {backfill?.running ? 'Backfilling…' : 'Backfill Companies'}
        </Button>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          Source: {source} · {blankTotal.toLocaleString()} blank company_id
        </span>
      </div>

      {backfillError && (
        <div className="text-sm rounded-lg border border-red-300 bg-red-50 text-red-700 px-3 py-2 dark:border-red-800 dark:bg-red-950 dark:text-red-300">
          {backfillError}
        </div>
      )}

      {backfill && (
        <div className="text-xs font-mono rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 space-y-0.5 text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300">
          {backfill.log.map((line, i) => <div key={i}>{line}</div>)}
          {backfill.summary && <div className="font-semibold text-emerald-700 dark:text-emerald-400">{backfill.summary}</div>}
        </div>
      )}

      <div className="text-sm text-slate-500 dark:text-slate-400 bg-blue-50 dark:bg-blue-950 border border-blue-200 rounded-lg px-3 py-2 dark:border-blue-800">
        Records with a blank <code className="font-mono text-xs bg-blue-100 px-1 rounded dark:bg-blue-900">company_id</code> are counted under <strong>No company ID (unassigned)</strong>. A store also counts for the company whose store_ids list names it, so a store stamped on only one side still attributes its patients. Payrolls are the exception: every payroll belongs to the logistics company, so blank payroll company IDs count under <strong>RGistics</strong> and are always read live from the server. Refresh reconciles every count from the server and repairs this device's cached stores, users, InterStore locations and payroll; patients and deliveries are counted from the server but their caches are the sync's job. Patients have no company_id field, so they are counted under the company of their store. A record attached to more than one company (App Users can be) is counted under each of them, so per-company counts can add up to more than the number of records. Backfill Companies stamps blanks on Store, Delivery, Payroll and AppUser with the single company's real record id.
      </div>

      {rows.map((row) => {
        const total = statDefs.reduce((sum, s) => sum + getCount(s.key, row.id), 0);
        return (
          <Card key={row.id} className="bg-surface border-surface">
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-2 text-base text-body">
                <Building2 className="w-5 h-5 text-slate-500 dark:text-slate-400" />
                {row.name}
                {row.isDefault && <Badge variant="secondary" className="text-xs">Default</Badge>}
                {row.isOrphaned && <Badge variant="destructive" className="text-xs">Orphaned ID</Badge>}
                <span className="ml-auto text-sm font-normal text-slate-500 dark:text-slate-400">{total.toLocaleString()} total records</span>
              </CardTitle>
              {row.company && (
                <CardDescription className="text-soft">
                  {row.company.contact_email || row.company.website_url || ''}
                </CardDescription>
              )}
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                {statDefs.map(({ key, label, Icon, color }) => (
                  <div
                    key={key}
                    className="flex flex-col items-center justify-center rounded-lg border p-3 gap-1 border-surface" style={{ background: 'var(--bg-slate-50)' }}
                  >
                    <Icon className={`w-4 h-4 ${color}`} />
                    <span className="text-xl font-bold text-body">
                      {getCount(key, row.id).toLocaleString()}
                    </span>
                    <span className="text-xs text-center text-soft">{label}</span>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
}