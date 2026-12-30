import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { base44 } from "@/api/base44Client";
import { isCashLikeType } from "@/components/utils/codPaymentTypes";
import { invokeWithLongTimeout } from "@/components/utils/squareLongTimeout";
import { useAppData } from "@/components/utils/AppDataContext";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Textarea } from "@/components/ui/textarea";
import { CheckCircle, Clock, CreditCard, Loader2, CloudDownload, RefreshCw, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { isAppOwner, userHasRole } from "@/components/utils/userRoles";
import LocationSummaryCard from "@/components/square/LocationSummaryCard";
import TransactionHistoryPanel from "@/components/square/TransactionHistoryPanel";
import CODItemDetailModal from "@/components/square/CODItemDetailModal";
import SyncStatusInline from "@/components/square/SyncStatusInline";
import BackgroundSyncProgressBar from "@/components/square/BackgroundSyncProgressBar";
import SquareCodViewSwitcher from "@/components/square/SquareCodViewSwitcher";
import SquareCodDatasetTable from "@/components/square/SquareCodDatasetTable";
import { changeCodTender, refundCodDelivery } from "@/components/square/codTenderActions";
import { markFailedCodRefunded } from "@/components/square/useSquareBalancesSummary";
import { getStatusBadge, getTypeBadge, getPaymentMethodBadge } from "@/components/square/badgeHelpers";
import { format } from "date-fns";
import * as squareCODOfflineManager from "@/components/utils/squareCODOfflineManager";
import { generateDriverColor, hexToRgba } from "@/components/utils/colorGenerator"; import { offlineDB } from "@/components/utils/offlineDatabase";

export default function SquareManagement() {
  const {
    currentUser: appCurrentUser,
    appUsers: appDataAppUsers,
    stores: appDataStores,
    patients: appDataPatients
  } = useAppData();
  const {
    syncSquareCODSnapshotOffline,
    getCatalogItemsOffline,
    getPaymentTransactionsOffline,
    getSquareCODSyncStatus,
    purgeSquareCODOfflineDataBeforeSync
  } = squareCODOfflineManager;

  const [catalogItems, setCatalogItems] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [backfillProgress, setBackfillProgress] = useState(null);

  // A response is a complete DB mirror only when the new backend built it
  // (txRetentionFloor present) and it actually carries rows. Empty/partial
  // responses must never replace-save the IDB tx history.
  // A response is the COMPLETE DB tx mirror only when the backend loaded its
// SquareTransaction table successfully (txListLoaded !== false) AND reports a
// retention floor with rows. A hollow response from a failed DB list (the
// backfill "tx: 0" chunks) must MERGE, never replace-save.
const finalDataHasCompleteTxMirror = (res, rows) =>
  res?.txListLoaded !== false && Boolean(res?.txRetentionFloor) && Array.isArray(rows) && rows.length > 0;
  const [error, setError] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const [locationIds, setLocationIds] = useState([]);
  const [locationConfigs, setLocationConfigs] = useState([]);
  const [stores, setStores] = useState([]);
  const [currentUser, setCurrentUser] = useState(null);
  const [currentAppUser, setCurrentAppUser] = useState(null);
  const [drivers, setDrivers] = useState([]);
  const [patients, setPatients] = useState([]);
  const [selectedDriverFilter, setSelectedDriverFilter] = useState('all');
  const [selectedStoreFilter, setSelectedStoreFilter] = useState('all');
  const [selectedDaysRange, setSelectedDaysRange] = useState(() => localStorage.getItem('square_cod_days_range') || '90');

  const [hasInitialLoadCompleted, setHasInitialLoadCompleted] = useState(false);
  const [selectedLocation, setSelectedLocation] = useState(null);
  const [selectedCODItem, setSelectedCODItem] = useState(null);
  const [allTransactions, setAllTransactions] = useState([]);
  const [deliveries, setDeliveries] = useState([]);
  const [activeView, setActiveView] = useState('catalog');
  const [itemToDelete, setItemToDelete] = useState(null);
  const [itemToArchive, setItemToArchive] = useState(null);
  const [itemToUnarchive, setItemToUnarchive] = useState(null);
  const [collectNote, setCollectNote] = useState('');
  const [soldCatalogItems, setSoldCatalogItems] = useState([]);
  const [syncStatus, setSyncStatus] = useState(null);
  const [lastCleanup] = useState(null);
  const [navHeight, setNavHeight] = useState(0);
  const [bgSyncProgress, setBgSyncProgress] = useState({ stage: 'idle' });
  const [isReconciling, setIsReconciling] = useState(false);
  const [isUpdatingCatalog, setIsUpdatingCatalog] = useState(false);
  const realtimeRefreshTimeoutRef = useRef(null);
  const lastRealtimeRefreshAtRef = useRef(0);
  const locationConfigsRef = useRef([]);
  const initialLoadKeyRef = useRef(null);
  const syncInFlightRef = useRef(false);
  const lastSyncAtRef = useRef(0);

  useEffect(() => {
    const measure = () => {
      const nav = document.querySelector('nav[data-mobile-bottom-nav]');
      const h = nav ? Math.ceil(nav.getBoundingClientRect().height) : 0;
      setNavHeight(h);
    };
    measure();
    window.addEventListener('resize', measure);
    const navEl = document.querySelector('nav[data-mobile-bottom-nav]');
    let ro;
    if ('ResizeObserver' in window && navEl) {
      ro = new ResizeObserver(measure);
      ro.observe(navEl);
    }
    return () => {
      window.removeEventListener('resize', measure);
      if (ro) ro.disconnect();
    };
  }, []);

  const loadSquareViewFromOffline = useCallback(async () => {
    const [offlineCatalog, offlineTransactions, updatedSyncStatus] = await Promise.all([
    getCatalogItemsOffline(),
    getPaymentTransactionsOffline(),
    getSquareCODSyncStatus()]
    );

    const sold = (offlineTransactions || []).filter((tx) => ['completed', 'refunded'].includes(tx.status));

    // null = IDB read FAILED (timeout/stall), not empty (owner report, Sep 30
    // 2026) — keep whatever is already on screen instead of zeroing the page.
    if (offlineCatalog !== null) setCatalogItems([...(offlineCatalog || [])]);
    if (offlineTransactions !== null) {
      setSoldCatalogItems([...(sold || [])]);
      setAllTransactions([...(offlineTransactions || [])]);
    }
    setSyncStatus(updatedSyncStatus ? { ...updatedSyncStatus } : updatedSyncStatus);

    // null passthrough (Sep 30 2026): a FAILED read must stay null through this
    // snapshot so callers (loadReconciliationFromOffline) can keep their current
    // lists — coalescing null → [] here made read failures zero the page.
    return {
      items: offlineCatalog === null ? null : (offlineCatalog || []),
      transactions: offlineTransactions === null ? null : (offlineTransactions || []),
      sold: offlineTransactions === null ? null : sold
    };
  }, [getCatalogItemsOffline, getPaymentTransactionsOffline, getSquareCODSyncStatus]);

  const refreshOfflineSquareFromOnlineEntities = useCallback(async () => {
    const loadAllRecords = async (entityApi) => {
      const pageSize = 1000;
      let skip = 0;
      let allRecords = [];
      while (true) {
        const page = await entityApi.list('-updated_date', pageSize, skip);
        if (!page?.length) break;
        allRecords = allRecords.concat(page);
        if (page.length < pageSize) break;
        skip += pageSize;
      }
      return allRecords;
    };

    const [catalogRecords, transactionRecords] = await Promise.all([
    loadAllRecords(base44.entities.SquareCatalogItems),
    loadAllRecords(base44.entities.SquareTransaction)]
    );

    await syncSquareCODSnapshotOffline({
      catalogItems: catalogRecords || [],
      transactions: transactionRecords || []
    });

    return {
      catalogRecords: catalogRecords || [],
      transactionRecords: transactionRecords || []
    };
  }, [syncSquareCODSnapshotOffline]);

  const loadDeliveriesFromOffline = useCallback(async (offlineDB, startDateStr, endDateStr) => {
    const allDeliveries = (await offlineDB.getDeliveriesByDateRange(startDateStr, endDateStr)) || [];
    return allDeliveries.filter((delivery) => delivery && delivery.delivery_date >= startDateStr && delivery.delivery_date <= endDateStr);
  }, []);

  const getLocalDateString = useCallback((date) => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }, []);

  const getSourceWindow = useCallback(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const startDate = new Date(today);
    startDate.setDate(today.getDate() - 90);
    return {
      startDateStr: getLocalDateString(startDate),
      endDateStr: getLocalDateString(today)
    };
  }, [getLocalDateString]);

  const loadSyncStatus = useCallback(async () => {
    try {
      const status = await getSquareCODSyncStatus();
      setSyncStatus(status);
      return status;
    } catch {
      return null;
    }
  }, [getSquareCODSyncStatus]);

  const mapCatalogRecordToUIItem = useCallback((record) => ({
    id: record.id,
    catalog_object_id: record.square_catalog_object_id || record.id,
    variation_id: null,
    name: record.item_name,
    description: record.description || '',
    price_cents: record.amount_cents ?? Math.round(Number(record.amount || 0) * 100),
    price_dollars: Number(record.amount || 0),
    location_id: record.location_id || '',
    present_at_locations: record.location_id ? [record.location_id] : [],
    present_at_all: false,
    updated_at: record.updated_date,
    version: record.square_catalog_version || 0,
    transaction_id: null,
    delivery_id: record.delivery_id,
    patient_id: record.patient_id,
    store_id: record.store_id,
    status: record.status || 'active',
    created_date: record.created_date,
    is_sold: false
  }), []);

  const loadReconciliationFromOffline = useCallback(async (offlineDB, startDateStr, endDateStr) => {
    // Strict reads + null guards (owner report, Sep 30 2026): a read timeout must
    // never zero the page — keep the current state when IDB is busy/stalled.
    let windowDeliveries, allOfflineDeliveries, offlineCatalogSnapshot;
    try {
      [windowDeliveries, allOfflineDeliveries, offlineCatalogSnapshot] = await Promise.all([
      loadDeliveriesFromOffline(offlineDB, startDateStr, endDateStr),
      offlineDB.getAllStrict(offlineDB.STORES.DELIVERIES),
      loadSquareViewFromOffline()]
      );
    } catch (readErr) {
      console.warn('[SquareManagement] loadReconciliationFromOffline: IDB read failed — keeping current lists:', readErr?.message);
      return;
    }

    const deliveriesToUse = (windowDeliveries || []).length > 0 ? windowDeliveries || [] : allOfflineDeliveries || [];
    setDeliveries([...(deliveriesToUse || [])]);
    if (offlineCatalogSnapshot?.items != null) setCatalogItems([...(offlineCatalogSnapshot.items || [])]);
    if (offlineCatalogSnapshot?.transactions != null) setAllTransactions([...(offlineCatalogSnapshot.transactions || [])]);
    if (offlineCatalogSnapshot?.sold != null) setSoldCatalogItems([...(offlineCatalogSnapshot.sold || [])]);
  }, [loadDeliveriesFromOffline, loadSquareViewFromOffline]);

  const refreshUiFromOfflineOnly = useCallback(async () => {
    // loadReconciliationFromOffline already calls loadSquareViewFromOffline internally —
    // calling it again here was causing a double-write to catalogItems/transactions state.
    const { startDateStr, endDateStr } = getSourceWindow();
    const { offlineDB } = await import('@/components/utils/offlineDatabase');
    await loadReconciliationFromOffline(offlineDB, startDateStr, endDateStr);
    await loadSyncStatus();
  }, [getSourceWindow, loadReconciliationFromOffline, loadSyncStatus]);

  // COD TENDER CHANGE from the Deliveries tab badges (owner spec Nov 10 2026):
  // tapping a Cash badge or a failed delivery's badge lets the owner switch it to
  // Debit, Credit or Refunded. The write itself is the SAME shared implementation
  // the Square Balances page uses, so fees / loan / folder never drift between
  // the two screens. A failed delivery's Refunded uses the failed-refund mark
  // (the amount returns to the card balance); a cash COD's Refunded clears the
  // COD outright and pulls its Square catalog item.
  const handleDatasetTenderChange = useCallback(async (row, type) => {
    const deliveryId = row?.rawDelivery?.id || row?.id;
    if (!deliveryId) return;
    const failed = String(row?.rawDelivery?.status || '').toLowerCase() === 'failed';
    if (type === 'Refunded' && failed) {
      const markRes = await markFailedCodRefunded(deliveryId, currentUser?.id || null);
      if (markRes?.ok === true) toast.success(markRes.message || 'Marked refunded — amount returned to the card balance');
      else toast.error(markRes?.message || 'Could not mark the COD as refunded');
    } else if (type === 'Refunded') {
      const res = await refundCodDelivery({ deliveryId });
      if (res.ok) toast.success(res.message); else toast.error(res.message);
    } else {
      const res = await changeCodTender({ deliveryId, toType: type });
      if (res.ok) toast.success(res.message); else toast.error(res.message);
    }
    await refreshUiFromOfflineOnly?.();
  }, [currentUser?.id, refreshUiFromOfflineOnly]);

  useEffect(() => {
    locationConfigsRef.current = locationConfigs || [];
  }, [locationConfigs]);

  const reconciliationRowsRef = useRef([]);
  const filteredCatalogRowsRef = useRef([]);
  const visibleStoreIdsRef = useRef(new Set());
  const selectedDriverUserIdsRef = useRef(new Set());

  const updateCatalogRef = useRef(null);

  const updateCatalog = useCallback(async (trigger = 'manual') => {
    if (isUpdatingCatalog || isSyncing) return;
    const ucStart = Date.now();
    setIsUpdatingCatalog(true);
    setError(null);
    // 'manual' = the button was clicked by a person; 'auto' = the post-sync
    // trigger fired it. Either way the button shows the same working state.
    globalThis.__squareCodAutoUpdateAt = Date.now();
    console.log(`[SquareManagement] UPDATE CATALOG STARTED (${trigger} click) at ${new Date().toLocaleTimeString()}`);
    try {
      // ── Add all reconciliation items (no catalog ID yet) to Square ───
      // Deletions are handled by the authoritative sync that follows.
      const catalogDeliveryIds = new Set(
        (filteredCatalogRowsRef.current || []).map((r) => r.rawDelivery?.id || r.id).filter(Boolean)
      );
      const rowsToAdd = (reconciliationRowsRef.current || []).filter((row) => {
        if (row.catalogId && row.catalogId !== '--') return false;
        const deliveryId = row.rawDelivery?.id || row.id;
        if (deliveryId && catalogDeliveryIds.has(deliveryId)) return false;
        return true;
      });

      const itemsToAdd = rowsToAdd.map((row) => {
        const delivery = row.rawDelivery;
        if (!delivery) return null;
        const patient = patients.find((p) => p?.id === delivery.patient_id || p?.patient_id === delivery.patient_id);
        return {
          deliveryId: delivery.id,
          patientName: patient?.full_name || null,
          storeId: delivery.store_id,
          codAmount: delivery.cod_total_amount_required,
          deliveryDate: delivery.delivery_date,
        };
      }).filter((item) => item && item.deliveryId && Number(item.codAmount) > 0);

      let addedCount = 0;
      let failedCount = 0;
      let pushResults = [];
      if (itemsToAdd.length > 0) {
        // Wait for the batch to fully complete — syncSquareCods creates the items
        // in Square AND persists SquareCatalogItems + SquareTransaction records.
        const res = await invokeWithLongTimeout('syncSquareCods', {
          items: itemsToAdd,
          deletions: [],
          skipBookkeeping: true, // offline-first: client writes IDB, then ONE bulk online mirror
        });
        const results = res?.data?.results || res?.results || [];
        pushResults = results;
        // Only 'ok' counts as added — 'skipped' means the backend refused
        // (collected, unconfigured store, etc.). Counting skips as added made
        // the button claim success while creating nothing (owner report, Sep 27).
        addedCount = results.filter((r) => r.status === 'ok').length;
        const skipped = results.filter((r) => r.status === 'skipped');
        failedCount = results.filter((r) => r.status === 'error').length;
        if (failedCount > 0) {
          const errs = results.filter((r) => r.status === 'error').map((r) => r.error).slice(0, 3).join('; ');
          throw new Error(`${failedCount} item(s) failed: ${errs}`);
        }
        if (skipped.length > 0) {
          const reasons = Array.from(new Set(skipped.map((r) => r?.result?.reason || r?.reason || 'skipped'))).slice(0, 3).join(', ');
          toast.info(`${skipped.length} item(s) skipped (${reasons})`);
        }
        console.log(`[SquareManagement] UPDATE CATALOG push done (${Date.now() - ucStart}ms): ${addedCount} ok, ${skipped.length} skipped, ${failedCount} errors`, results);
      }

      // ── Merge created items locally — NO follow-up Square sync ─────────
      // The push (syncSquareCods) already created the items in the Square
      // Catalog API AND wrote both DBs (online bookkeeping + IDB). Running a
      // full re-sync right after duplicated the whole Square API burst and
      // tripped rate limits (owner spec, Sep 27 2026: the DBs are already
      // updated; the next sync pulls transactions/cleanups as usual).
      if (addedCount > 0) {
        const okResults = pushResults.filter((r) => r?.status === 'ok');
        const deliveryById = new Map(
          (reconciliationRowsRef.current || [])
            .map((row) => row.rawDelivery)
            .filter(Boolean)
            .map((d) => [d.id, d])
        );
        const createdRecords = okResults.map((r) => {
          // Backend offline-first mode returns the exact bookkeeping payloads
          if (r.result?.catPayload) return { ...r.result.catPayload };
          const d = deliveryById.get(r.deliveryId);
          const store = (stores || []).find((st) => st?.id === (d?.store_id || r.result?.storeId));
          const config = getConfigForStore(store);
          const amt = Number(d?.cod_total_amount_required || 0);
          return {
            square_catalog_object_id: r.result?.catalogObjectId || null,
            square_catalog_version: r.result?.catalogVersion || null,
            item_name: r.result?.itemName || null,
            description: '',
            amount: amt,
            amount_cents: Math.round(amt * 100),
            delivery_id: r.deliveryId,
            delivery_date: d?.delivery_date || r.result?.deliveryDate || null,
            patient_id: d?.patient_id || null,
            store_id: d?.store_id || r.result?.storeId || null,
            location_id: r.result?.locationId || config?.square_location_id || null,
            status: 'active',
          };
        }).filter((c) => c.square_catalog_object_id);
        const createdTxRecords = okResults
          .filter((r) => r.result?.txPayload)
          .map((r) => ({ id: `bookkeeping_${r.deliveryId}`, ...r.result.txPayload }));
        console.log('[SquareManagement] UPDATE CATALOG merging created records into IDB:', createdRecords);
        if (createdRecords.length > 0) {
          // Serialize IDB mutations so two rapid runs (auto + retry, double
          // click) can't interleave clearStore/bulkSave cycles.
          const prevLock = globalThis.__squareCatalogIdbLock || Promise.resolve();
          await prevLock.catch(() => {});
          let releaseLock;
          globalThis.__squareCatalogIdbLock = new Promise((res) => { releaseLock = res; });
          let fullIdbCatalog = [];
          try {
            const { offlineDB } = await import('@/components/utils/offlineDatabase');
            const currentRecords = await offlineDB.getAll(offlineDB.STORES.SQUARE_CATALOG_ITEMS);
            // Replace any stale records for the same deliveries with the fresh ones
            // Merge by delivery_id (one bookkeeping row per delivery);
            // freshly created records win over any stale rows.
            const mergedCatalog = new Map();
            (currentRecords || []).filter(Boolean).forEach((rec) => { if (!mergedCatalog.has(rec.delivery_id)) mergedCatalog.set(rec.delivery_id, rec); });
            createdRecords.forEach((c) => mergedCatalog.set(c.delivery_id, c));
            fullIdbCatalog = Array.from(mergedCatalog.values());
            await squareCODOfflineManager.saveCatalogItemsOffline(fullIdbCatalog);
            // Pending bookkeeping txs are UPSERTED into the correct store
            // (SQUARE_TRANSACTIONS). NEVER replace-save here: the old code read
            // the undefined PAYMENT_TRANSACTIONS store (always []), then
            // replace-saved that empty set — wiping ALL 714 retained txs, which
            // flooded the reconcile list with 139 collected CODs (Sep 28).
            if (createdTxRecords.length > 0) {
              await offlineDB.bulkSave(offlineDB.STORES.SQUARE_TRANSACTIONS, createdTxRecords);
            }

            // UI updates ONLY after every IDB write resolved (the "too soon" bug)
            const [uiCatalog2, uiTxs2] = await Promise.all([
              squareCODOfflineManager.getCatalogItemsOffline(),
              squareCODOfflineManager.getPaymentTransactionsOffline(),
            ]);
            // null = read FAILED, not empty (owner report, Sep 30 2026) — keep
            // the current lists rather than zeroing the page.
            if (uiCatalog2 !== null) setCatalogItems([...(uiCatalog2 || [])]);
            if (uiTxs2 !== null) {
              setAllTransactions([...(uiTxs2 || [])]);
              setSoldCatalogItems([...(uiTxs2 || [])].filter((tx) => ['completed', 'refunded'].includes(tx?.status)));
            }
            window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
            // Rebuild the reconcile state straight from IDB (no Square API) so
            // the delivery↔catalog links settle completely.
            await runReconcile();
          } finally {
            releaseLock?.();
          }
          // ONE background bulk call mirrors the ENTIRE offline catalog to
          // the online DB (owner spec, Sep 27 2026). No per-item writes.
          invokeWithLongTimeout('syncSquareCods', {
            mode: 'bulkSaveBookkeeping',
            catalogRecords: fullIdbCatalog,
            txRecords: createdTxRecords,
          }).then((r2) => {
            const d2 = r2?.data || r2 || {};
            console.log('[SquareManagement] Bulk online mirror done:', d2);
          }).catch((e2) => {
            console.warn('[SquareManagement] Bulk online mirror failed (next sync will rebuild):', e2?.message);
          });
        }
      }

      // OWNER REPORT (Dec 22 2026): the auto trigger runs from every sync, so these
      // two toasts fired on their own. Auto passes log; a manual Update Catalog tap
      // still confirms on screen.
      if (trigger === 'auto' || trigger === 'auto-retry') {
        console.log(`[SquareManagement] Catalog ${addedCount > 0 ? `updated: ${addedCount} item(s) added to Square` : 'synced — no new items to add'} (${trigger}, silent)`);
      } else if (addedCount > 0) {
        toast.success(`Catalog updated: ${addedCount} item(s) added to Square`);
      } else {
        toast.success('Catalog synced — no new items to add');
      }
      console.log(`[SquareManagement] UPDATE CATALOG COMPLETE (${trigger} click, ${Date.now() - ucStart}ms) — ${addedCount} added`);
    } catch (err) {
      console.error(`[SquareManagement] UPDATE CATALOG FAILED (${trigger} click, ${Date.now() - ucStart}ms):`, err?.message, err?.status ? `(status ${err.status})` : '', err?.response?.status ? `(http ${err.response.status})` : '');
      toast.error('Catalog update failed: ' + err.message);
      setError(err.message);
      // Rate-limit failures on the AUTO trigger get ONE delayed retry —
      // manual-sync runs kept 429ing right after the sync's Square burst
      // (owner report, Sep 27). 60s gives the Square rate window time to
      // fully recover, and the retry logs itself so we can see whether the
      // limit is Square-side or platform-side.
      if (trigger === 'auto' && /rate limit/i.test(String(err?.message || ''))) {
        setTimeout(() => {
          console.log('[SquareManagement] UPDATE CATALOG auto-retry after rate limit (60s later)');
          globalThis.__squareCodAutoUpdateAt = 0;
          updateCatalogRef.current?.('auto-retry');
        }, 60000);
      }
    } finally {
      setIsUpdatingCatalog(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isUpdatingCatalog, isSyncing, patients]);
  updateCatalogRef.current = updateCatalog;

  const runReconcile = useCallback(async (preloaded) => {
    setIsReconciling(true);
    try {
      const { offlineDB } = await import('@/components/utils/offlineDatabase');

      // Load all deliveries + transactions from offline DB — reconciliationRows useMemo does the matching.
      // STRICT reads (owner report, Sep 30 2026): the plain getAll() swallows
      // timeouts and returns [], which zeroed EVERY list on the owner's tablet
      // right after a sync (slower storage + the sync's write burst = read
      // stalls). Strict reads THROW on failure so we keep the current lists
      // instead of replacing them with empty ones.
      //
      // Speed spec (Sep 30 2026): `preloaded` lets the post-sync call skip the
      // triple IDB re-read + decrypt entirely — the sync already holds exactly
      // what it just wrote (merged deliveries + saved catalog/tx sets), so
      // re-reading the PHI store only re-decrypts thousands of records for
      // identical data. Other callers (Reconcile button, updateCatalog) still
      // read from IDB.
      let allOfflineDeliveries = preloaded?.deliveries || null;
      let offlineCatalog = preloaded?.catalogItems || null;
      let offlineTransactions = preloaded?.transactions || null;
      try {
        if (allOfflineDeliveries === null || offlineCatalog === null || offlineTransactions === null) {
          [allOfflineDeliveries, offlineCatalog, offlineTransactions] = await Promise.all([
          offlineDB.getAllStrict(offlineDB.STORES.DELIVERIES),
          offlineDB.getAllStrict(offlineDB.STORES.SQUARE_CATALOG_ITEMS),
          offlineDB.getAllStrict(offlineDB.STORES.SQUARE_TRANSACTIONS)]
          );
        }
      } catch (readErr) {
        console.error('[SquareManagement] RECONCILE: IDB read FAILED — keeping current lists (NOT zeroing):', readErr?.message);
        toast.info('Device storage was busy — lists left as-is. Try Refresh in a moment.');
        return;
      }

      setDeliveries([...(allOfflineDeliveries || [])]);
      setCatalogItems([...(offlineCatalog || [])]);
      setAllTransactions([...(offlineTransactions || [])]);
      setSoldCatalogItems([...(offlineTransactions || []).filter((tx) => ['completed', 'refunded'].includes(tx.status))]);

      // OWNER REPORT (Dec 22 2026): this fired on EVERY sync/reconcile pass, so
      // 'Reconciliation list updated' kept re-appearing while the app worked. The
      // lists are on screen already - the rebuild is background bookkeeping, not an
      // outcome, so it stays silent. Failures still toast (the catch below).
      console.log('[SquareManagement] RECONCILE list rebuilt from IDB:', {
        deliveries: allOfflineDeliveries?.length || 0,
        catalogItems: offlineCatalog?.length || 0,
        transactions: offlineTransactions?.length || 0,
      });
    } catch (err) {
      toast.error('Reconcile failed: ' + err.message);
    } finally {
      setIsReconciling(false);
    }
  }, []);

  // ── 6-month SquareTransaction backfill (AppOwner only) ──────────────────
  // One-time scan: pulls 6 months of Square orders in monthly chunks (each
  // call stays under the 120s client timeout), rebuilds the SquareTransaction
  // history, stamps matched collections, and keeps everything back to the
  // earliest uncollected COD (the retention floor). Collected tx rows older
  // than the floor are purged. The final chunk's response is the complete
  // DB-mirror set — saved to IDB so every list comparison has full history.
  const runSixMonthBackfill = async () => {
    if (isSyncing || backfillProgress) return;
    setIsSyncing(true);
    setError(null);
    try {
      const { offlineDB } = await import('@/components/utils/offlineDatabase');
      // Owner spec (Sep 29 2026): months 1-3 (0-90 days) are already collected
      // by the regular sync, so the backfill only re-fetches Square orders for
      // months 4-6 (90-180 days). The final response still carries the FULL
      // DB tx mirror (all 6 months) via the server-side merge, so IDB ends up
      // with the complete history either way. 7-day chunks: each call returns
      // faster so progress moves visibly.
      const CHUNK = 7, TOTAL = 180, MIN_DAYS = 90;
      let finalData = null;
      const txUnion = new Map();
      const txUnionKeyOf = (t) => `${t?.square_transaction_id || ''}::${t?.raw_square_data?.line_item_uid || t?.id || ''}`;
      const backfillT0 = Date.now();
      const chunkCount = Math.ceil((TOTAL - MIN_DAYS) / CHUNK);
      let chunkIdx = 0;
      console.log(`[SquareManagement] BACKFILL START at ${new Date().toLocaleTimeString()} — ${chunkCount} chunks, days ${TOTAL}->${MIN_DAYS} (${CHUNK}-day sets)`);
      for (let start = TOTAL; start > MIN_DAYS; start -= CHUNK) {
        const end = Math.max(MIN_DAYS, start - CHUNK);
        chunkIdx += 1;
        const chunkT0 = Date.now();
        setBackfillProgress(`Chunk ${chunkIdx}/${chunkCount}: pulling Square orders ${start}-${end} days back...`);
        const res = await invokeWithLongTimeout('squareGetCodData2', {
          forceDeliveryRefresh: true,
          daysBack: TOTAL,
          orderChunk: { startDaysAgo: start, endDaysAgo: end },
        });
        finalData = res?.data || res || null;
        // UNION the tx records from every chunk (owner fix, Sep 29 2026): the
        // old code trusted ONLY the final chunk's response, but chunk calls can
        // return hollow sets (rate-limit/DB-list failure mid-run produced
        // "tx: 0" for every chunk after the first) — replace-saving the hollow
        // final response wiped IDB even though chunk 1 returned the full
        // 716-row mirror. The union keeps every row any chunk produced;
        // the save prunes rows no chunk reported.
        (finalData?.transactionRecords || []).forEach((t) => {
          if (t) txUnion.set(txUnionKeyOf(t), t);
        });
        console.log(`[SquareManagement] Backfill chunk ${chunkIdx}/${chunkCount} done in ${((Date.now() - chunkT0) / 1000).toFixed(1)}s at ${new Date().toLocaleTimeString()}`, { startDaysAgo: start, endDaysAgo: end, tx: finalData?.transactionRecords?.length, floor: finalData?.txRetentionFloor, union: txUnion.size });
      }
      console.log(`[SquareManagement] BACKFILL LOOP COMPLETE — ${chunkIdx} chunks in ${((Date.now() - backfillT0) / 1000).toFixed(1)}s at ${new Date().toLocaleTimeString()}`);
      if (!finalData) throw new Error('Backfill returned no data');

      // Final chunk's response = the complete retained set when it loaded
      // successfully (txListLoaded + floor + rows); the union is only the
      // fallback when the final chunk came back hollow — the union can also
      // hold rows that later chunks purged as collected-old, so a COMPLETE
      // final mirror always wins.
      const finalChunkRows = finalData.transactionRecords || [];
      const finalChunkIsMirror = finalDataHasCompleteTxMirror(finalData, finalChunkRows);
      const transactionRecords = finalChunkIsMirror ? finalChunkRows : Array.from(txUnion.values());
      console.log('[SquareManagement] Backfill final tx set:', { source: finalChunkIsMirror ? 'final-mirror' : 'chunk-union', rows: transactionRecords.length });
      const catalogRecords = finalData.catalogRecords || [];
      const strippedDeliveries = Array.isArray(finalData.deliveries) ?
        finalData.deliveries.map(({ delivery_route_breadcrumbs, encoded_polyline, proof_photo_urls, signature_image_url, ...rest }) => rest) :
        [];
      await squareCODOfflineManager.saveCatalogItemsOffline(catalogRecords);
      // New-backend responses carry txRetentionFloor and are the COMPLETE retained
      // DB set — safe to replace-save. Old/partial responses (no floor field, e.g.
      // during deploy propagation) get MERGED instead so IDB history is never wiped.
      if (finalDataHasCompleteTxMirror(finalData, transactionRecords)) {
        const txSave = await squareCODOfflineManager.savePaymentTransactionsOffline(transactionRecords);
        if (!txSave?.success) {
          console.error('[SquareManagement] Backfill: IDB tx save FAILED — history untouched:', txSave?.error);
          toast.error('Tx history save failed — existing data kept: ' + (txSave?.error || 'unknown'));
        }
      } else {
        const { offlineDB } = await import('@/components/utils/offlineDatabase');
        const keyOf = (t) => `${t?.square_transaction_id || ''}::${t?.raw_square_data?.line_item_uid || t?.id || ''}`;
        const existing = await offlineDB.getAll(offlineDB.STORES.SQUARE_TRANSACTIONS) || [];
        const merged = new Map((existing || []).map((t) => [keyOf(t), t]));
        (transactionRecords || []).forEach((t) => { if (t) merged.set(keyOf(t), { ...merged.get(keyOf(t)), ...t }); });
        await squareCODOfflineManager.savePaymentTransactionsOffline(Array.from(merged.values()));
      }

      const existing = (await offlineDB.getAll(offlineDB.STORES.DELIVERIES)) || [];
      const existingMap = new Map(existing.map((r) => [r.id, r]));
      (strippedDeliveries || []).forEach((r) => {
        if (!r?.id) return;
        const prev = existingMap.get(r.id);
        if (prev) existingMap.set(r.id, { ...prev, ...r, delivery_notes: prev.delivery_notes || r.delivery_notes || '' });
        else existingMap.set(r.id, r);
      });
      await offlineDB.replaceAllRecords(offlineDB.STORES.DELIVERIES, Array.from(existingMap.values()));

      const [uiCatalog, uiTransactions] = await Promise.all([
        squareCODOfflineManager.getCatalogItemsOffline(),
        squareCODOfflineManager.getPaymentTransactionsOffline()
      ]);
      const { startDateStr, endDateStr } = getSourceWindow();
      const windowedDeliveries = await loadDeliveriesFromOffline(offlineDB, startDateStr, endDateStr);
      setDeliveries([...(windowedDeliveries.length > 0 ? windowedDeliveries : Array.from(existingMap.values()))]);
      // null = read FAILED, not empty (Sep 30 2026) — keep current lists.
      if (uiCatalog !== null) setCatalogItems([...(uiCatalog || [])]);
      if (uiTransactions !== null) {
        setAllTransactions([...(uiTransactions || [])]);
        setSoldCatalogItems([...(uiTransactions || []).filter((tx) => ['completed', 'refunded'].includes(tx?.status))]);
      }
      window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
      window.dispatchEvent(new CustomEvent('offlineSyncComplete'));

      toast.success(`Backfill complete — ${transactionRecords.length} transactions, history back to ${finalData.txRetentionFloor || 'floor'}`);

      // The reconcile list only shows deliveries inside the selected Days Range
      // (default 90). Backfilled history spans 180 days, and uncollected CODs
      // past 90 days (Susan Gillie's $35 on Jun 22 — 99 days back) would never
      // surface as New Catalog Items, so no item was ever created for them.
      // Widen the window to 180 before reconciling so the auto Update Catalog
      // pass sees every uncollected COD in the backfilled period.
      if (Number(selectedDaysRange || 90) < 180) {
        console.log('[SquareManagement] Backfill: widening reconcile Days Range to 180 so pre-90-day CODs surface');
        setSelectedDaysRange('180');
      }

      // Final step per owner spec: reconcile. The Catalog + Transaction pages now
      // match against the full 6-month tx history in IDB.
      await runReconcile();

      // ── Owner spec (Sep 28 2026): after comparing 6 months of COD deliveries
      // against the Square Transaction API, every UNCOLLECTED COD must be
      // added to the offline Square Catalog Items DB, the UI updated, and the
      // items pushed to the Square Catalog API. After runReconcile those
      // deliveries surface as NEW CATALOG ITEMS in the reconcile list, so the
      // proven Update Catalog path performs the remaining steps: push to
      // Square → merge created records into the offline DB → UI update.
      // (isSyncing released + 1s render flush — same re-bind pattern as the
      // sync's STEP 5.)
      setIsSyncing(false);
      // Short render yield re-binds updateCatalogRef (old fixed 1s wait just
      // burned time — speed spec, Sep 30 2026).
      await new Promise((r) => setTimeout(r, 50));
      console.log('[SquareManagement] Backfill: running Update Catalog path for uncollected items');
      await updateCatalogRef.current?.('auto');
    } catch (err) {
      console.error('[SquareManagement] Backfill failed:', err);
      setError(err?.message || 'Backfill failed');
      toast.error('Backfill failed: ' + (err?.message || 'unknown error'));
    } finally {
      setBackfillProgress(null);
      setIsSyncing(false);
    }
  };

  // ── Apply one squareGetCodData2 response ────────────────────────────────
  // OWNER SPEED SPEC (Dec 12 2026): "for the Square COD's to collect sync I need
  // it to fast sync just the last 7 days first, then update the DB's and UI and
  // broadcast, then silently in the background sync the remaining of the past 90
  // days." So this apply path runs TWICE: the 7-day pass is user-facing
  // (reconcile + Update Catalog trigger + completion toast) and the 90-day
  // backfill is silent. Both write IDB, rebuild every list through the same
  // reconcile and fire the same broadcast events, so the page ends up holding
  // the full window either way.
  const applyCodSyncResult = async (codData, { silent = false, syncStartMs = Date.now() } = {}) => {
    const transactionRecords = codData.transactionRecords || [];
    const catalogRecords = codData.catalogRecords || [];
    const strippedDeliveries = Array.isArray(codData.deliveries) ?
      codData.deliveries.map(({ delivery_route_breadcrumbs, encoded_polyline, proof_photo_urls, signature_image_url, ...rest }) => rest) :
      [];
    const deletedCount = (codData.deletedCatalogIds || []).length;

    // Sync online → offline (IDB writes only, no UI state)
    // Speed spec (Sep 30 2026): the saves now diff against the existing IDB
    // rows and only write CHANGED records, so an ordinary sync (nothing
    // collected, nothing new) does near-zero encryption work instead of
    // re-encrypting and rewriting the whole catalog + 6-month tx mirror.
    let savedCatalogSet = null; // what IDB now holds, for the preloaded reconcile
    const catSave = await squareCODOfflineManager.saveCatalogItemsOffline(catalogRecords);
    if (catSave?.success && (catalogRecords || []).length > 0) savedCatalogSet = catalogRecords;
    // Guard the IDB tx history: a replace-save only happens when the response
    // is a COMPLETE DB mirror (new backend: txRetentionFloor present AND rows).
    // Partial/empty responses (old backend mid-deploy, failed order fetch)
    // would otherwise wipe 6 months of history on every device.
    let savedTxSet = null; // what IDB now holds, for the preloaded reconcile
    if (finalDataHasCompleteTxMirror(codData, transactionRecords)) {
      const txSave = await squareCODOfflineManager.savePaymentTransactionsOffline(transactionRecords);
      if (!txSave?.success) {
        console.error('[SquareManagement] Sync: IDB tx save FAILED — history untouched:', txSave?.error);
      } else if ((transactionRecords || []).length > 0) {
        savedTxSet = transactionRecords;
      }
    } else {
      const keyOf = (t) => `${t?.square_transaction_id || ''}::${t?.raw_square_data?.line_item_uid || t?.id || ''}`;
      const existingTxs = (await offlineDB.getAll(offlineDB.STORES.SQUARE_TRANSACTIONS)) || [];
      const mergedTxs = new Map((existingTxs || []).map((t) => [keyOf(t), t]));
      (transactionRecords || []).forEach((t) => { if (t) mergedTxs.set(keyOf(t), { ...mergedTxs.get(keyOf(t)), ...t }); });
      const mergedTxSave = await squareCODOfflineManager.savePaymentTransactionsOffline(Array.from(mergedTxs.values()));
      if (mergedTxSave?.success) savedTxSet = Array.from(mergedTxs.values());
      console.warn('[SquareManagement] Partial/empty tx response — merged into IDB instead of replace-save', { rows: transactionRecords?.length, floor: codData?.txRetentionFloor });
    }

    // Merge deliveries non-destructively — preserve local-only fields (delivery_notes,
    // encoded_polyline, etc.) that squareGetCodData2 doesn't return in its stripped payload.
    // STRICT read (Sep 30 2026): a silent-[] timeout used to make this merge
    // run on a phantom EMPTY store and the replace wiped local-only fields.
    // On failure we skip the merge-write entirely — IDB keeps its records.
    let existing;
    try {
      existing = (await offlineDB.getAllStrict(offlineDB.STORES.DELIVERIES)) || [];
    } catch (readErr) {
      console.error('[SquareManagement] Sync STEP 3: DELIVERIES read FAILED — skipping non-destructive merge (IDB untouched):', readErr?.message);
      existing = null;
    }
    const existingMap = new Map((existing || []).map((r) => [r.id, r]));
    // Speed spec (Sep 30 2026): the old flow replaceAllRecords'd the ENTIRE
    // deliveries store every sync — re-encrypting and rewriting every row
    // (AES-GCM on a PHI store, thousands of records) even when nothing
    // changed. This is the single slowest IDB step of the sync. Now we
    // bulkSave only the CHANGED records: server rows whose updated_date or
    // content differs from what's stored, plus brand-new ones. Pruning is
    // unnecessary here by construction — the merged set is existing + server
    // rows, so nothing can be missing that replaceAllRecords would have
    // deleted (server-side deletions were never pruned by this path anyway).
    let changedDeliveries = [];
    if (existing !== null) {
      changedDeliveries = (strippedDeliveries || []).filter((r) => {
        if (!r?.id) return false;
        const prev = existingMap.get(r.id);
        if (!prev) return true; // brand-new row
        if (r.updated_date !== prev.updated_date) return true; // cheap fast-path
        // updated_date identical but content could still differ — deep compare
        const merged = { ...prev, ...r, delivery_notes: prev.delivery_notes || r.delivery_notes || '' };
        return JSON.stringify(merged) !== JSON.stringify(prev);
      }).map((r) => {
        const prev = existingMap.get(r.id);
        // Shallow-merge server fields on top of existing record, but keep
        // any local-only fields the server strip omitted.
        return prev ? { ...prev, ...r, delivery_notes: prev.delivery_notes || r.delivery_notes || '' } : r;
      });
      if (changedDeliveries.length > 0) {
        await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, changedDeliveries);
      }
    }
    (strippedDeliveries || []).forEach((r) => {
      if (!r?.id) return;
      const prev = existingMap.get(r.id);
      if (prev) {
        existingMap.set(r.id, { ...prev, ...r, delivery_notes: prev.delivery_notes || r.delivery_notes || '' });
      } else {
        existingMap.set(r.id, r);
      }
    });
    console.log(`[SquareManagement] SYNC STEP 3: IDB saved — ${transactionRecords.length} txs, ${catalogRecords.length} catalog, ${deletedCount} deleted, deliveries changed ${existing === null ? 'SKIPPED (read failed)' : changedDeliveries.length + '/' + (strippedDeliveries || []).length}`);

    // ── STEP 3: run the reconcile system (rebuilds every list and updates
    // the UI state). Preloaded with the data this sync JUST wrote to IDB —
    // skips the triple getAllStrict re-read + decrypt (speed spec, Sep 30
    // 2026). savedCatalogSet/savedTxSet are null when the save was a no-op
    // (empty incoming set) — then IDB holds the OLD rows and we must read.
    const preloaded = (existing !== null && savedCatalogSet !== null && savedTxSet !== null) ? {
      deliveries: Array.from(existingMap.values()),
      catalogItems: savedCatalogSet,
      transactions: savedTxSet,
    } : null;
    await runReconcile(preloaded);
    console.log(`[SquareManagement] SYNC STEP 3: reconcile complete — lists + UI rebuilt ${preloaded ? 'from pre-sync data (IDB re-read skipped)' : 'from offline DB'}`);

    // ── STEP 4: update the UI from the rebuilt state ────────────────
    window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
    window.dispatchEvent(new CustomEvent('offlineSyncComplete'));
    console.log('[SquareManagement] SYNC STEP 4: UI updated');

    if (!silent) {
      // ── STEP 5 (FINAL): run the Update Catalog path for everything the
      // sync marked as a NEW CATALOG ITEM (owner spec, Sep 28 2026). A short
      // render yield comes FIRST: runReconcile's setStates haven't re-rendered
      // yet, so reading the refs synchronously saw the PRE-sync list — that's
      // why Update Catalog only ever ran after the SECOND sync (owner report,
      // Sep 28). 50ms is plenty (refs are assigned during the render commit,
      // not in effects); the old fixed 1000ms just burned sync time (speed
      // spec, Sep 30 2026). Worst case a missed rebind = item created on the
      // next sync/manual button, same graceful fallback as before.
      await new Promise((r) => setTimeout(r, 50));
      try {
        const catalogDeliveryIds = new Set(
          (filteredCatalogRowsRef.current || []).map((r) => r.rawDelivery?.id || r.id).filter(Boolean)
        );
        const hasNewItems = (reconciliationRowsRef.current || []).some((row) => {
          if (row.catalogId && row.catalogId !== '--') return false;
          const deliveryId = row.rawDelivery?.id || row.id;
          if (deliveryId && catalogDeliveryIds.has(deliveryId)) return false;
          const delivery = row.rawDelivery;
          return !!(delivery && Number(delivery.cod_total_amount_required) > 0);
        });
        console.log(`[SquareManagement] SYNC STEP 5: New Catalog Items present = ${hasNewItems}`);
        if (hasNewItems) {
          // Only the isSyncing STATE is released (updateCatalog guards on
          // it) — the in-flight refs/global stay held until the sync's
          // finally, so no second sync trigger can start mid-STEP-5 and
          // double-run the Square API burst into a rate limit (owner
          // report, Sep 28). The 1s flush re-binds updateCatalogRef to the
          // re-rendered callback whose isSyncing closure is now false.
          setIsSyncing(false);
          // Short render yield re-binds updateCatalogRef to the re-rendered
          // callback whose isSyncing closure is now false (the old 1s wait
          // just burned sync time — speed spec, Sep 30 2026).
          await new Promise((r) => setTimeout(r, 50));
          console.log('[SquareManagement] SYNC STEP 5: running Update Catalog path');
          await updateCatalogRef.current?.('auto');
        } else {
          console.log('[SquareManagement] SYNC STEP 5: no New Catalog Items — skipping Update Catalog');
        }
      } catch (e) {
        console.warn('[SquareManagement] SYNC STEP 5: Update Catalog trigger failed:', e?.message);
      }

      // ── Toast with combined results ──
      const parts = [`${transactionRecords.length} transactions`];
      if (deletedCount > 0) parts.push(`removed ${deletedCount} collected item(s)`);
      const serverMs = Number(codData?.timings?.[codData.timings.length - 1]?.ms || 0);
      const totalSec = Math.round((Date.now() - syncStartMs) / 1000);
      parts.push(`${totalSec}s total (server ${Math.round((serverMs || totalSec * 1000) / 1000)}s + device ${Math.max(0, totalSec - Math.round((serverMs || 0) / 1000))}s)`);
      console.log('[SquareManagement] SYNC STAGE TIMINGS (server):', codData?.timings);
      // OWNER REPORT (Dec 22 2026): the page-load auto sync toasted 'Sync complete'
      // every time the COD page opened (and on every background pass), which is part
      // of the toast flood. A sync nobody asked for now reports to the console only;
      // a sync the owner tapped still confirms on screen.
      if (silent) {
        console.log(`[SquareManagement] SYNC COMPLETE (silent) — ${parts.join(', ')}`);
      } else {
        toast.success(`Sync complete — ${parts.join(', ')}`);
      }
      console.log(`[SquareManagement] SYNC COMPLETE at ${new Date().toLocaleTimeString()} — ${transactionRecords.length} txs, ${catalogRecords.length} catalog, ${deletedCount} deleted`);
    } else {
      // Silent background pass: IDB, lists and broadcast events were already
      // updated above — no toast and no second Update Catalog burst.
      console.log(`[SquareManagement] SYNC STEP 6: 90-day backfill applied silently — ${transactionRecords.length} txs, ${catalogRecords.length} catalog, ${deletedCount} deleted`);
    }
  };

  // ── Phase 2: silent 90-day backfill ─────────────────────────────────────
  // Runs detached after the fast pass has already updated the page. One pass at
  // a time (codBackfillRef) so a re-sync cannot stack Square API bursts.
  const codBackfillRef = useRef(false);
  const startCodHistoryBackfill = ({ orderFetchSince = null, syncStartMs = Date.now() } = {}) => {
    if (codBackfillRef.current) return;
    codBackfillRef.current = true;
    (async () => {
      try {
        console.log(`[SquareManagement] SYNC STEP 6: 90-day backfill starting${orderFetchSince ? " (incremental since " + orderFetchSince + ")" : " (full 90-day window)"}`);
        const res = await invokeWithLongTimeout('squareGetCodData2', {
          forceDeliveryRefresh: true,
          daysBack: 90,
          ...(orderFetchSince ? { orderFetchSince } : {}),
        });
        const backfillData = res?.data || res || {};
        await applyCodSyncResult(backfillData, { silent: true, syncStartMs });
        // Only the completed 90-day pass stamps the incremental marker, so a
        // failed backfill can never leave a coverage gap and the fast 7-day
        // pass can never shorten the backfill's window.
        localStorage.setItem('squareCod_lastOrderFetchAt', String(Date.now()));
        console.log('[SquareManagement] SYNC STEP 6: 90-day backfill complete', backfillData?.timings);
      } catch (e) {
        console.warn('[SquareManagement] SYNC STEP 6: 90-day backfill FAILED:', e?.message, e?.status || '');
      } finally {
        codBackfillRef.current = false;
      }
    })();
  };
  const syncFromSquare = async ({ force = false, silent = false } = {}) => {
    const now = Date.now();
    // SHARED guards (localStorage-level): page load fired the sync TWICE even
    // with window-global guards (owner log 12:24 AM, Sep 28) — the builder
    // bridge hot-swaps a NEW module version (builder-bridge.js?t=...276)
    // while the OLD one (t=...236) is still mid-run, and each version runs in
    // its own realm where globalThis flags never meet. localStorage is shared
    // by every instance/iframe of this origin, so the lock and cooldown live
    // there. The lease (4 min) self-expires if a sync dies without a finally,
    // so a crashed run can't deadlock the page.
    // force = MANUAL SYNC BUTTON: overrides the lock/cooldown and re-syncs the
    // FULL 90-day window (owner request, Sep 28) — the incremental order-fetch
    // marker is cleared so step 2 pulls every order again. A sync already in
    // flight is still respected (a double-run would be worse than the wait).
    const LS_INFLIGHT = 'squareCodSync_inFlightUntil';
    const LS_START = 'squareCodSync_lastStartAt';
    const leaseUntil = Number(localStorage.getItem(LS_INFLIGHT) || 0);
    const lastStart = Number(localStorage.getItem(LS_START) || 0);
    if (force) {
      localStorage.removeItem('squareCod_lastOrderFetchAt');
      if (syncInFlightRef.current || leaseUntil > now) {
        console.log('[SquareManagement] SYNC SKIPPED — another sync is already running');
        toast.info('A sync is already running — it will finish shortly');
        return;
      }
      console.log('[SquareManagement] SYNC STARTED (manual, cooldown overridden, full 90-day window)');
    } else if (leaseUntil > now || lastStart > 0 && now - lastStart < 30000 || syncInFlightRef.current || now - lastSyncAtRef.current < 30000) {
      console.log('[SquareManagement] SYNC SKIPPED — already running or cooling down');
      return;
    }
    localStorage.setItem(LS_INFLIGHT, String(now + 240000));
    localStorage.setItem(LS_START, String(now));

    const g = globalThis;
    g.__squareCodSyncInFlight = true;
    g.__squareCodLastSyncAt = now;
    syncInFlightRef.current = true;
    lastSyncAtRef.current = now;
    setIsSyncing(true);
    setError(null);
    const syncStartMs = Date.now(); // total sync duration for the completion toast (speed spec, Sep 30 2026)
    console.log(`[SquareManagement] SYNC STARTED at ${new Date().toLocaleTimeString()}`);

    try {
      const { offlineDB } = await import('@/components/utils/offlineDatabase');

      // ── STEP 1: Load from the offline catalog & transaction DB, update the UI.
      // Speed spec (Sep 30 2026): these IDB reads (catalog + tx decrypt) used to
      // run to completion BEFORE the server call started, serializing device
      // storage time in front of the whole sync. They only update the "while
      // you wait" lists, so they now run in PARALLEL with STEP 2 — the total
      // is now max(step1, server) instead of step1 + server.
      const step1Promise = Promise.all([
        squareCODOfflineManager.getCatalogItemsOffline(),
        squareCODOfflineManager.getPaymentTransactionsOffline(),
      ]).then(([step1Catalog, step1Txs]) => {
        setIsLoading(false);
        // null = IDB read FAILED (timeout/stall), NOT an empty store (owner report,
        // Sep 30 2026: the tablet's reads right after a big sync timed out and
        // zeroed every list). Keep the current on-screen state instead.
        if (step1Catalog !== null) setCatalogItems([...(step1Catalog || [])]);
        if (step1Txs !== null) {
          setAllTransactions([...(step1Txs || [])]);
          setSoldCatalogItems([...(step1Txs || []).filter((tx) => ['completed', 'refunded'].includes(tx?.status))]);
        }
        if (step1Catalog === null || step1Txs === null) {
          console.warn('[SquareManagement] SYNC STEP 1: offline read FAILED (kept current lists) — catalog:', step1Catalog === null ? 'FAILED' : 'ok', 'txs:', step1Txs === null ? 'FAILED' : 'ok');
        } else {
          console.log(`[SquareManagement] SYNC STEP 1: offline load — ${(step1Catalog || []).length} catalog, ${(step1Txs || []).length} txs → UI`);
        }
      }).catch(() => setIsLoading(false));
      setIsLoading(false);

      // ── STEP 2: Single API call — catalog + transactions + cleanup in one pass ──
      // squareGetCodData2 now fetches catalog + orders once, builds transaction records,
      // matches deliveries, and deletes collected catalog items — all inline.
      // No intermediate UI state changes happen during this phase.
      let syncError = null;
      let codData = null;
      // Incremental order fetch marker (owner speed spec, Sep 28): the 90-day
      // BACKFILL passes the last successful fetch minus a 7-day overlap so the
      // backend only pulls COMPLETED Square orders created since then. Older
      // orders are already mirrored in the retained DB rows the response merges
      // in. No marker / stale marker (14d) → full window. Only the completed
      // backfill stamps it, so a failed sync never leaves a coverage gap and the
      // fast 7-day pass never eats the backfill's window.
      const LS_ORDER_SINCE = 'squareCod_lastOrderFetchAt';
      const lastOrderFetch = Number(localStorage.getItem(LS_ORDER_SINCE) || 0);
      const orderFetchSince = (lastOrderFetch > 0 && Date.now() - lastOrderFetch < 14 * 86400000)
        ? new Date(lastOrderFetch - 7 * 86400000).toISOString()
        : null;
      try {
        // ── PHASE 1 (fast, user-facing): THE LAST 7 DAYS OF SQUARE ORDERS ────
        // Owner speed spec (Dec 12 2026): the page used to wait for the whole
        // 90-day Square ORDER fetch before it showed anything. The last 7 days
        // are the part that changes during the day, so they are fetched first,
        // written to IDB, reconciled and broadcast — and only then does the rest
        // of the window backfill in the background (startCodHistoryBackfill).
        //
        // daysBack STAYS 90 on purpose: the backend uses it for the delivery
        // window that collection matching and the out-of-window stamped-delivery
        // cleanup walk. Shortening it to 7 pushes almost every delivery into the
        // "out-of-window" bucket, and that path re-scans MONTHS of Square orders
        // (WIDE-LOOKBACK COLLECTED-CONFIRMED SCAN) to look for older
        // collections — measured slower than the 90-day call, not faster. Only
        // the ORDER fetch window is narrowed here, via orderFetchSince, which is
        // the one input that actually costs Square time.
        const fastOrderSince = new Date(Date.now() - 7 * 86400000).toISOString();
        console.log(`[SquareManagement] SYNC STEP 2a: fast Square fetch starting (squareGetCodData2, daysBack=90, orders since ${fastOrderSince})`);
        const fastResponse = await invokeWithLongTimeout('squareGetCodData2', {
          forceDeliveryRefresh: true,
          daysBack: 90,
          orderFetchSince: fastOrderSince,
        });
        codData = fastResponse?.data || fastResponse || {};
        console.log(`[SquareManagement] SYNC STEP 2a: fast fetch done — ${(codData.transactions || codData.transactionRecords || []).length} txs, ${(codData.catalog || codData.catalogRecords || []).length} catalog, ${(codData.deletedCatalogIds || []).length} deleted`, 'server timings:', codData?.timings);
        // Let the parallel STEP 1 UI load settle (it never blocks the server call;
        // by now it has almost always finished long ago).
        await step1Promise;
      } catch (err) {
        syncError = err;
        console.error('[SquareManagement] SYNC STEP 2a: fast Square fetch FAILED:', err?.message, err?.status || '');
      }

      if (!syncError && codData) {
        await applyCodSyncResult(codData, { silent: false, syncStartMs });
        // Phase 2 — the remaining 83 days, silently, once the page is current.
        startCodHistoryBackfill({ orderFetchSince, syncStartMs });
      } else if (syncError) {
        console.error('[SquareManagement] SYNC FAILED — falling back to entity API', { error: syncError?.message });
        setError(syncError.message);
        // Fallback: try loading transactions + catalog from online DB entity API
        // The admin's sync populates these entities; drivers can read them directly.
        try {
          const loadAllFromEntity = async (entityApi) => {
            const pageSize = 1000; let skip = 0; let all = [];
            while (true) {
              const page = await entityApi.list('-updated_date', pageSize, skip);
              if (!page?.length) break;
              all = all.concat(page);
              if (page.length < pageSize) break;
              skip += pageSize;
            }
            return all;
          };
          const [fallbackCatalog, fallbackTx] = await Promise.all([
            loadAllFromEntity(base44.entities.SquareCatalogItems).catch(() => []),
            loadAllFromEntity(base44.entities.SquareTransaction).catch(() => [])
          ]);
          if ((fallbackTx?.length || 0) > 0 || (fallbackCatalog?.length || 0) > 0) {
            await squareCODOfflineManager.syncSquareCODSnapshotOffline({
              catalogItems: fallbackCatalog || [],
              transactions: fallbackTx || []
            });
            await loadSquareViewFromOffline();
            const { startDateStr, endDateStr } = getSourceWindow();
            const windowedDeliveries = await loadDeliveriesFromOffline(offlineDB, startDateStr, endDateStr);
            if (windowedDeliveries.length > 0) setDeliveries([...windowedDeliveries]);
            toast.success(`Loaded ${fallbackTx?.length || 0} transactions from server (sync was slow)`);
          } else {
            await loadSquareViewFromOffline();
            toast.error('Sync failed: ' + syncError.message);
          }
        } catch (fallbackErr) {
          console.error('[SquareManagement] Fallback entity load failed:', fallbackErr);
          await loadSquareViewFromOffline();
          toast.error('Sync failed: ' + syncError.message);
        }
      }
    } catch (err) {
      setError(err.message);
      await refreshUiFromOfflineOnly();
      toast.error('Failed to sync: ' + err.message);
    } finally {
      syncInFlightRef.current = false;
      globalThis.__squareCodSyncInFlight = false;
      // Release the cross-instance lock and stamp the cooldown at sync END —
      // stamping it at sync START let a slow first sync (30s+) immediately
      // re-trigger a duplicate sync when a page-load trigger landed right
      // after the cooldown elapsed (owner report, Sep 28).
      localStorage.setItem('squareCodSync_inFlightUntil', '0');
      localStorage.setItem('squareCodSync_lastStartAt', String(Date.now()));
      globalThis.__squareCodLastSyncAt = Date.now();
      setIsSyncing(false);
      setIsLoading(false);
      await loadSyncStatus();
    }
  };

  useEffect(() => {
    localStorage.setItem('square_cod_days_range', selectedDaysRange);
  }, [selectedDaysRange]);

  // Immediately load deliveries, stores, and locationConfigs from offline DB on first mount
  // Mount-time hydration: load all Square COD data from offline DB immediately.
  // This runs BEFORE appCurrentUser arrives so the filter chain (locationConfigs,
  // stores, deliveries, catalogItems) is populated on first paint.
  useEffect(() => {
    (async () => {
      try {
        const { offlineDB } = await import('@/components/utils/offlineDatabase');
        const [allDeliveries, allLocationConfigs, allStores] = await Promise.all([
        offlineDB.getAll(offlineDB.STORES.DELIVERIES),
        offlineDB.getAll(offlineDB.STORES.SQUARE_LOCATION_CONFIGS),
        offlineDB.getAll(offlineDB.STORES.STORES)]
        );
        // Hydrate all three — filter chain needs all three to show any rows.
        if ((allStores || []).length > 0) setStores(allStores);
        if ((allLocationConfigs || []).length > 0) {
          setLocationConfigs([...allLocationConfigs]);
          locationConfigsRef.current = allLocationConfigs;
          setLocationIds(allLocationConfigs.map((c) => c?.square_location_id).filter(Boolean));
        }
        if ((allDeliveries || []).length > 0) setDeliveries([...allDeliveries]);

        // Load via the offline manager so records are normalized the same way
        // as after a full syncFromSquare (mapCatalogEntityToUIItem applied).
        const [normalizedCatalog, normalizedTransactions] = await Promise.all([
        getCatalogItemsOffline(),
        getPaymentTransactionsOffline()]
        );
        if ((normalizedCatalog || []).length > 0) setCatalogItems([...normalizedCatalog]);
        if ((normalizedTransactions || []).length > 0) {
          setAllTransactions([...normalizedTransactions]);
          setSoldCatalogItems([...normalizedTransactions.filter((tx) => ['completed', 'refunded'].includes(tx?.status))]);
        }
      } catch (_) {/* non-critical — full sync fires shortly after */}
    })();
  }, []); // runs once on mount

  // Seed stores as soon as appDataStores is available (even before appCurrentUser) — sink only, never clear
  useEffect(() => {
    const nextStores = (appDataStores || []).filter(Boolean);
    if (nextStores.length > 0) setStores(nextStores);
  }, [appDataStores]);

  // Direct one-time-per-mount server refresh for SquareLocationConfig.
  // The boot-time priority fetch (useLayoutInit) only re-fetches this entity when
  // the device's offline cache is EMPTY (squareConfigsMissing) — once ANY configs
  // are cached, that gate never fires again on this device. So a store whose Square
  // location gets created, renamed, or flips active/inactive AFTER the cache was
  // first seeded is invisible on that device forever (reported: Londonderry missing
  // from every store filter/dropdown on Sep 22, 2026 despite being active server-side).
  // This page needs current status to decide which stores to show, so it bypasses
  // that gate and always pulls a fresh copy on mount, merging into both React state
  // and the offline cache so other pages/next boots benefit too.
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const fresh = await base44.entities.SquareLocationConfig.list();
        if (!mounted || !(fresh || []).length) return;
        setLocationConfigs(fresh);
        locationConfigsRef.current = fresh;
        setLocationIds(fresh.map((c) => c?.square_location_id).filter(Boolean));
        const { offlineDB } = await import('@/components/utils/offlineDatabase');
        await offlineDB.bulkSave(offlineDB.STORES.SQUARE_LOCATION_CONFIGS, fresh).catch(() => {});
      } catch (err) {
        console.warn('[SquareManagement] Direct SquareLocationConfig refresh failed:', err?.message || err);
      }
    })();
    return () => { mounted = false; };
  }, []); // once per mount — deliberately independent of the offline-cache-gated boot fetch

  // Keep patients in sync without triggering the heavy lookup-data sync effect
  // Merge (not replace) so the role-neutral patient loader below survives —
  // appDataPatients is role-scoped (the dashboard fetches only the user's
  // city's patients), but reconciliation matching uses fuzzy patient-name
  // matching that requires the FULL list to behave identically for admins
  // and drivers.
  useEffect(() => {
    const nextPatients = (appDataPatients || []).filter(Boolean);
    if (nextPatients.length > 0) {
      setPatients((prev) => {
        const map = new Map();
        (prev || []).forEach((p) => { if (p?.id) map.set(p.id, p); });
        nextPatients.forEach((p) => { if (p?.id) map.set(p.id, p); });
        return Array.from(map.values());
      });
    }
  }, [appDataPatients]);

  // ── Role-neutral patient loader ───────────────────────────────────────
  // The Square sync (squareGetCodData2) is role-neutral at the backend (uses
  // serviceRole), but the reconciliation matching on this page falls back to
  // fuzzy patient-name + amount + location matching when a transaction has
  // no direct delivery_id link yet. That fallback relies on the local
  // `patients` state. Without this loader, drivers see only their city's
  // patients → fallback silently fails → collected deliveries stay as
  // "New Catalog Items" for drivers but get filtered out for admins who
  // have the full patient list. Patient entity has empty RLS, so every
  // authenticated user reads the full list — paginated here for safety.
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const pageSize = 1000;
        let skip = 0;
        const all = [];
        while (true) {
          const page = await base44.entities.Patient.list('-updated_date', pageSize, skip);
          if (!page?.length) break;
          all.push(...page.filter(Boolean));
          if (page.length < pageSize) break;
          skip += pageSize;
        }
        if (mounted && all.length > 0) {
          setPatients((prev) => {
            const map = new Map();
            (prev || []).forEach((p) => { if (p?.id) map.set(p.id, p); });
            all.forEach((p) => { if (p?.id) map.set(p.id, p); });
            return Array.from(map.values());
          });
        }
      } catch (err) {
        console.warn('[SquareManagement] Failed to load full patient list:', err?.message || err);
      }
    })();
    return () => { mounted = false; };
  }, []);

  // ── Role-neutral SquareTransaction loader ─────────────────────────────
  // The Square COD sync (`squareGetCodData2`) returns matched transactions,
  // but only the ones corresponding to live Square orders inside the lookback
  // window — every other SquareTransaction record the company ever persisted
  // (manually recorded, collected-cleanup marked, imported, etc.) is left
  // out. The local IDB gets cleared-and-rewritten from that filtered slice,
  // so drivers whose collected deliveries were collected outside that
  // window never see the transaction that already matched them — those
  // deliveries look unmatched and show up as bogus "New Catalog Items".
  // Load EVERY SquareTransaction record directly (entity has empty RLS, so
  // every authenticated user reads the same set) and merge it into the
  // local state so transaction-driven reconciliation filters work
  // identically for admins and drivers.
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const pageSize = 1000;
        let skip = 0;
        const all = [];
        while (true) {
          const page = await base44.entities.SquareTransaction.list('-updated_date', pageSize, skip);
          if (!page?.length) break;
          all.push(...page.filter(Boolean));
          if (page.length < pageSize) break;
          skip += pageSize;
        }
        if (mounted && all.length > 0) {
          setAllTransactions((prev) => {
            const map = new Map();
            (prev || []).forEach((t) => { if (t?.id) map.set(t.id, t); });
            all.forEach((t) => { if (t?.id) map.set(t.id, t); });
            return Array.from(map.values());
          });
          setSoldCatalogItems((prev) => {
            const map = new Map();
            (prev || []).forEach((t) => { if (t?.id) map.set(t.id, t); });
            all.filter((t) => ['completed', 'refunded'].includes(t?.status)).forEach((t) => { if (t?.id) map.set(t.id, t); });
            return Array.from(map.values());
          });
        }
      } catch (err) {
        console.warn('[SquareManagement] Failed to load full SquareTransaction list:', err?.message || err);
      }
    })();
    return () => { mounted = false; };
  }, []);

  // ── Role-neutral Delivery loader ────────────────────────────────────
  // The Reconcile tab's filter reads `deliveries` state. On mount that state
  // is hydrated from offline IDB, which is populated by either the
  // Dashboard's date-scoped sync or by `syncFromSquare` (only fires if the
  // user explicitly clicks Sync). Deliveries that exist in the online DB
  // but were never synced into IDB (e.g. older-than-current-month dates) are
  // silently dropped from the Reconcile list even though every other filter
  // would pass them. Load every Delivery record in the lookback window
  // directly from the online entity (entity has empty RLS, so every
  // authenticated user reads the same set) and merge into `deliveries`
  // state AND into offline IDB, so reconciliation sees the same set of
  // rows an admin sees — without requiring the user to manually run Sync.
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const startDate = new Date();
        startDate.setHours(0, 0, 0, 0);
        startDate.setDate(startDate.getDate() - Number(selectedDaysRange || 90));
        const startDateStr = getLocalDateString(startDate);

        const pageSize = 500;
        let skip = 0;
        const fetched = [];
        // Fetch deliveries within the lookback window. status/docs-with-cod
        // are not filtered here — the reconcile filter applies those. We
        // only narrow by date to keep the payload bounded.
        while (true) {
          const page = await base44.entities.Delivery.filter(
            { delivery_date: { $gte: startDateStr } },
            '-updated_date',
            pageSize,
            skip
          );
          if (!page?.length) break;
          fetched.push(...page.filter(Boolean));
          if (page.length < pageSize) break;
          skip += pageSize;
          if (skip > 10000) break; // hard safety cap
        }

        if (mounted && fetched.length > 0) {
          setDeliveries((prev) => {
            const map = new Map();
            (prev || []).forEach((d) => { if (d?.id) map.set(d.id, d); });
            fetched.forEach((d) => {
              if (!d?.id) return;
              const existing = map.get(d.id);
              // Preserve ULID-encoded/local-only fields if the record already exists
              map.set(d.id, existing ? { ...existing, ...d } : d);
            });
            return Array.from(map.values());
          });

          // Persist into IDB so subsequent mounts (and other pages that
          // read from IDB) reflect the full set without needing another
          // network round-trip. Merge non-destructively — never wipe records
          // that IDB might already have but our query window excluded.
          try {
            const { offlineDB } = await import('@/components/utils/offlineDatabase');
            const existing = (await offlineDB.getAll(offlineDB.STORES.DELIVERIES)) || [];
            const map = new Map(existing.map((r) => [r.id, r]));
            fetched.forEach((r) => {
              if (!r?.id) return;
              const cur = map.get(r.id);
              // Keep any local-only fields (e.g. encoded_polyline) on the
              // existing record so we don't lose routing data by overwriting
              map.set(r.id, cur ? { ...cur, ...r } : r);
            });
            await offlineDB.replaceAllRecords(offlineDB.STORES.DELIVERIES, Array.from(map.values()));
          } catch (_) { /* non-critical — state already updated */ }
        }
      } catch (err) {
        console.warn('[SquareManagement] Failed to load full Delivery list:', err?.message || err);
      }
    })();
    return () => { mounted = false; };
  }, [selectedDaysRange, getLocalDateString]);

  // ARCHIVED / UNARCHIVED COD backfill (Oct 1 2026): archived CODs can be far
  // older than the 90-day delivery_date window (their delivery_date never
  // changes), so the windowed loads never fetch them. But archiving/unarchiving
  // bumps updated_date, so fetch recent-updated deliveries and keep only rows
  // with an Archived payment or the cod_unarchived_at stamp — this powers the
  // ARCHIVED section's "all archived items, any age" rule.
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const updatedSince = new Date(Date.now() - 90 * 86400000).toISOString();
        const pageSize = 500;
        let skip = 0;
        const found = [];
        while (true) {
          const page = await base44.entities.Delivery.filter(
            { updated_date: { $gte: updatedSince } },
            '-updated_date',
            pageSize,
            skip
          );
          if (!page?.length) break;
          for (const d of page) {
            if (!d?.id) continue;
            const archived = (Array.isArray(d.cod_payments) ? d.cod_payments : []).some((p) => String(p?.type || '').toLowerCase() === 'archived' && Number(p?.amount || 0) > 0);
            if (archived || d.cod_unarchived_at) found.push(d);
          }
          if (page.length < pageSize) break;
          skip += pageSize;
          if (skip > 10000) break; // hard safety cap
        }
        if (mounted && found.length > 0) {
          setDeliveries((prev) => {
            const map = new Map();
            (prev || []).forEach((d) => { if (d?.id) map.set(d.id, d); });
            for (const d of found) map.set(d.id, d);
            return Array.from(map.values());
          });
          // Mirror into IDB (merge, never replace) — RECONCILE rebuilds the page
          // lists from IDB, so without this an old archived row would vanish from
          // the ARCHIVED section right after any Reconcile/Sync.
          try {
            const { offlineDB } = await import('@/components/utils/offlineDatabase');
            const existing = (await offlineDB.getAll(offlineDB.STORES.DELIVERIES)) || [];
            const map = new Map(existing.map((r) => [r.id, r]));
            for (const r of found) {
              if (!r?.id) continue;
              const cur = map.get(r.id);
              map.set(r.id, cur ? { ...cur, ...r } : r);
            }
            await offlineDB.replaceAllRecords(offlineDB.STORES.DELIVERIES, Array.from(map.values()));
          } catch (idbErr) {
            console.warn('[SquareManagement] Archived COD backfill IDB merge failed:', idbErr?.message);
          }
          console.log('[SquareManagement] Archived/Unarchived COD backfill:', found.length, 'row(s) merged');
        }
      } catch (err) {
        console.warn('[SquareManagement] Archived COD backfill fetch failed:', err?.message || err);
      }
    })();
    return () => { mounted = false; };
  }, []);

  // Always sync lookup data whenever appData changes (no early-return guard on stores length)
  useEffect(() => {
    if (!appCurrentUser) return;

    const syncLookupData = async () => {
      try {
        const { offlineDB } = await import('@/components/utils/offlineDatabase');
        const nextLocationConfigs = (await offlineDB.getAll(offlineDB.STORES.SQUARE_LOCATION_CONFIGS)) || [];
        const nextStores = (appDataStores || []).filter(Boolean);
        const nextPatients = (appDataPatients || []).filter(Boolean);
        const nextDrivers = (appDataAppUsers || []).
        filter((user) => Array.isArray(user?.app_roles) && user.app_roles.includes('driver')).
        sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity));
        const currentAppUserRecord = (appDataAppUsers || []).find((user) => user?.user_id === appCurrentUser?.id) || null;

        setCurrentUser(appCurrentUser || null);
        setCurrentAppUser(currentAppUserRecord);

        // For drivers: lock view to catalog, pre-select their own driver filter
        const isDriver = !!(appCurrentUser && !isAppOwner(appCurrentUser) && userHasRole(appCurrentUser, 'driver'));
        if (isDriver) {
          setActiveView('catalog');
          if (currentAppUserRecord?.id) setSelectedDriverFilter(currentAppUserRecord.id);
          setSelectedStoreFilter('all');
        }
        // SINK: never clear existing data with an empty array — only update if new data is non-empty
        if (nextStores.length > 0) setStores(nextStores);
        if (nextPatients.length > 0) setPatients(nextPatients);
        if (nextDrivers.length > 0) setDrivers(nextDrivers);
        if (nextLocationConfigs.length > 0) {
          setLocationConfigs(nextLocationConfigs);
          locationConfigsRef.current = nextLocationConfigs;
          setLocationIds(nextLocationConfigs.map((config) => config?.square_location_id).filter(Boolean));
        } else {
























          // Keep whatever was already loaded from offline DB on mount
        }return { offlineDB, nextLocationConfigs };} catch (err) {console.error('Failed to sync lookup data:', err);return null;}}; // First load: also load deliveries and trigger Square sync
    if (!initialLoadKeyRef.current) {// CRITICAL: Don't lock the initialLoadKey until we have locationConfigs.
      // appCurrentUser often arrives before appDataStores, which means locationConfigs
      // would be empty when the filter chain evaluates — filtering out every delivery row.
      // Wait until either the offline DB or appDataStores has produced configs.
      const configsReady = (locationConfigsRef.current || []).length > 0 || (appDataStores || []).length > 0;if (!configsReady) return; // re-runs when appDataStores arrives
      initialLoadKeyRef.current = true;(async () => {const result = await syncLookupData();if (!result) return;try {const { offlineDB } = result;const { startDateStr, endDateStr } = getSourceWindow();await loadReconciliationFromOffline(offlineDB, startDateStr, endDateStr);await loadSquareViewFromOffline();setIsLoading(false);setHasInitialLoadCompleted(true);await syncFromSquare({ silent: true });setBgSyncProgress({ stage: 'idle' });
        } catch (err) {
          console.error('Failed to load COD data:', err);
          setIsLoading(false);
        }
      })();
    } else {
      // Subsequent updates: just refresh lookup data so filters re-evaluate
      syncLookupData();
    }
  // Note: appDataPatients intentionally excluded — patient data is large and changes
  // frequently (location updates etc.). We only need it for the lookup cache set via
  // setPatients; re-running the full sync on every patient update was the primary
  // cause of the Square COD page lagging.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appCurrentUser, appDataAppUsers, appDataStores]);

  // Intentionally no effect here — initial load already calls refreshUiFromOfflineOnly inline.
  // A separate effect caused a redundant double-reload immediately after mount.

  useEffect(() => {
    if (!hasInitialLoadCompleted) return;

    let isActive = true;
    // Debounce: wait 5s after a change before refreshing, and only if 60s have elapsed since last refresh.
    // This prevents the heavy refreshOfflineSquareFromOnlineEntities from firing constantly during active syncs.
    const scheduleLocalRealtimeRefresh = () => {
      const now = Date.now();
      if (now - lastRealtimeRefreshAtRef.current < 60000) return; // 60s cooldown
      if (realtimeRefreshTimeoutRef.current) clearTimeout(realtimeRefreshTimeoutRef.current);

      realtimeRefreshTimeoutRef.current = setTimeout(async () => {
        if (!isActive || isSyncing || isReconciling || syncInFlightRef.current) return;
        lastRealtimeRefreshAtRef.current = Date.now();
        // Only refresh the UI from the offline DB — skip the heavy entity pagination
        await refreshUiFromOfflineOnly();
      }, 5000);
    };

    const unsubscribeCatalogItems = base44.entities.SquareCatalogItems.subscribe(scheduleLocalRealtimeRefresh);
    const unsubscribeTransactions = base44.entities.SquareTransaction.subscribe(scheduleLocalRealtimeRefresh);

    return () => {
      isActive = false;
      if (realtimeRefreshTimeoutRef.current) clearTimeout(realtimeRefreshTimeoutRef.current);
      unsubscribeCatalogItems?.();
      unsubscribeTransactions?.();
    };
  }, [hasInitialLoadCompleted, isSyncing, isReconciling, refreshUiFromOfflineOnly]);

  // Resolve a SquareLocationConfig for a store by name match OR legacy ID
  const getConfigForStore = useCallback((store) => {
    if (!store) return null;
    return locationConfigs.find((c) => c?.store_name === store.name) ||
    locationConfigs.find((c) => store.square_location_config_id && c?.id === store.square_location_config_id) ||
    null;
  }, [locationConfigs]);

  // Resolve a store for a config by matching store.name === config.store_name
  const getStoreForConfig = useCallback((config) => {
    if (!config?.store_name) return null;
    return stores.find((s) => s?.name === config.store_name) || null;
  }, [stores]);

  const getStoreColor = (storeId) => {
    const colors = [
    { bg: 'rgba(148, 163, 184, 0.08)', border: 'rgb(148, 163, 184)', hover: 'rgba(148, 163, 184, 0.12)' },
    { bg: 'rgba(55, 65, 81, 0.08)', border: 'rgb(55, 65, 81)', hover: 'rgba(55, 65, 81, 0.12)' },
    { bg: 'rgba(156, 163, 175, 0.08)', border: 'rgb(156, 163, 175)', hover: 'rgba(156, 163, 175, 0.12)' },
    { bg: 'rgba(71, 85, 105, 0.08)', border: 'rgb(71, 85, 105)', hover: 'rgba(71, 85, 105, 0.12)' }];

    const sortedStores = [...stores].sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity));
    const index = sortedStores.findIndex((s) => s.id === storeId);
    return colors[index % colors.length];
  };

  const getDriversForLocation = (locationId) => {
    const config = locationConfigs.find((c) => c.square_location_id === locationId);
    if (!config) return [];
    return drivers.filter((d) => d.square_location_ids && d.square_location_ids.includes(config.id));
  };

  const parseSquareItemName = (itemName) => {
    if (!itemName) return { deliveryDate: null, storeAbbr: null, patientName: null };
    try {
      const today = new Date();
      const msInDay = 24 * 60 * 60 * 1000;
      let tempName = itemName;
      let deliveryDate = null;
      let storeAbbr = null;

      const dateMatch = tempName.match(/^(\d{1,2})[\/-](\d{1,2})/);
      if (dateMatch) {
        const month = Number(dateMatch[1]);
        const day = Number(dateMatch[2]);
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
          const inferredDate = new Date(today.getFullYear(), month - 1, day);
          if (inferredDate.getTime() - today.getTime() > 45 * msInDay) inferredDate.setFullYear(inferredDate.getFullYear() - 1);
          deliveryDate = format(inferredDate, 'yyyy-MM-dd');
          tempName = tempName.substring(dateMatch[0].length);
        }
      }

      const storeMatch = tempName.match(/\(([^)]+)\)/);
      if (storeMatch) {
        storeAbbr = storeMatch[1].trim();
        tempName = tempName.replace(storeMatch[0], '');
      }

      const patientNameRaw = tempName.replace(/^[\s\-\u2014\(\)]+/, '').trim();
      const patientName = patientNameRaw.length > 1 ? patientNameRaw : null;

      return { deliveryDate, storeAbbr, patientName };
    } catch {
      return { deliveryDate: null, storeAbbr: null, patientName: null };
    }
  };

  const getMonthDayKey = (value) => {
    if (!value) return '';
    const isoMatch = String(value).match(/^\d{4}-(\d{2})-(\d{2})$/);
    if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}`;
    const parsed = parseSquareItemName(value);
    if (parsed?.deliveryDate) {
      const [, month, day] = parsed.deliveryDate.split('-');
      return `${month}-${day}`;
    }
    return '';
  };

  const buildLocationDateAmountSignature = (locationId, dateValue, amountValue) => {
    const amountCents = Math.round(Number(amountValue || 0) * 100);
    return `${locationId || ''}::${getMonthDayKey(dateValue) || 'unknown-date'}::${amountCents}`;
  };

  const hasBeenSoldInSquare = (catalogItem) => {
    const catalogPrice = catalogItem.price_dollars || (catalogItem.price_cents || 0) / 100;
    const catalogSignature = buildLocationDateAmountSignature(catalogItem.location_id, catalogItem.delivery_date || catalogItem.name, catalogPrice);
    return soldCatalogItems.some((payment) => {
      const paymentSignature = buildLocationDateAmountSignature(payment.location_id, payment.item_name, payment.amount);
      return paymentSignature === catalogSignature;
    });
  };

  // A delivery's COD is ARCHIVED (Square page Archive action / Archived collection
  // type) when any cod_payment row is type 'Archived' with a positive amount.
  // Archived CODs are written off: removed from the Square catalog (item deleted,
  // never re-created), excluded from every total, and shown only in the ARCHIVED
  // section at the bottom of the list.
  function isArchivedDelivery(delivery) {
    const payments = Array.isArray(delivery?.cod_payments) ? delivery.cod_payments : [];
    return payments.some((p) => String(p?.type || '').toLowerCase() === 'archived' && Number(p?.amount || 0) > 0);
  }

  // A delivery is considered a "manual override" (collected without Square) if it has
  // Debit or Credit cod_payments recorded and no matching Square transaction.
  // These should be excluded from Reconcile and Catalog tabs.
  function isManualCardOverride(delivery) {
    const payments = Array.isArray(delivery?.cod_payments) ? delivery.cod_payments : [];
    if (payments.length === 0) return false;
    return payments.some((p) => p?.type === 'Debit' || p?.type === 'Credit') &&
      payments.every((p) => p?.type === 'Debit' || p?.type === 'Credit');
  }

  function getDeliveryPaymentAmountSet(delivery) {
    const amounts = new Set();
    const totalRequired = Math.round(Number(delivery?.cod_total_amount_required || 0) * 100);
    if (totalRequired > 0) amounts.add(totalRequired);
    const codPayments = Array.isArray(delivery?.cod_payments) ? delivery.cod_payments : [];
    let splitTotal = 0;
    codPayments.forEach((payment) => {
      const amount = Math.round(Number(payment?.amount || 0) * 100);
      if (amount > 0) {
        amounts.add(amount);
        splitTotal += amount;
      }
    });
    if (splitTotal > 0) amounts.add(splitTotal);
    return amounts;
  }

  function getTransactionAmountSet(transaction) {
    const amounts = new Set();
    const totalAmount = Math.round(Number(transaction?.amount || 0) * 100);
    if (totalAmount > 0) amounts.add(totalAmount);
    return amounts;
  }

  function amountSetsIntersect(left, right) {
    for (const value of left) if (right.has(value)) return true;
    return false;
  }

  const normalizePatientName = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const getPatientNameTokens = (value) => normalizePatientName(value).split(' ').map((part) => part.trim()).filter((part) => part.length >= 2);
  const getLevenshteinDistance = (a, b) => {
    const left = String(a || '');
    const right = String(b || '');
    if (!left) return right.length;
    if (!right) return left.length;
    const matrix = Array.from({ length: left.length + 1 }, () => Array(right.length + 1).fill(0));
    for (let i = 0; i <= left.length; i += 1) matrix[i][0] = i;
    for (let j = 0; j <= right.length; j += 1) matrix[0][j] = j;
    for (let i = 1; i <= left.length; i += 1) {
      for (let j = 1; j <= right.length; j += 1) {
        const cost = left[i - 1] === right[j - 1] ? 0 : 1;
        matrix[i][j] = Math.min(matrix[i - 1][j] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j - 1] + cost);
      }
    }
    return matrix[left.length][right.length];
  };
  const patientNamesMatch = (patientName, transactionItemName) => {
    const normalizedPatient = normalizePatientName(patientName);
    const normalizedTransaction = normalizePatientName(transactionItemName);
    if (!normalizedPatient || !normalizedTransaction) return false;
    if (normalizedTransaction.includes(normalizedPatient) || normalizedPatient.includes(normalizedTransaction)) return true;
    const patientTokens = getPatientNameTokens(normalizedPatient);
    const transactionTokens = getPatientNameTokens(normalizedTransaction);
    if (!patientTokens.length || !transactionTokens.length) return false;
    const partialMatch = patientTokens.every((patientToken) => transactionTokens.some((transactionToken) => transactionToken.includes(patientToken) || patientToken.includes(transactionToken)));
    if (partialMatch) return true;
    return patientTokens.every((patientToken) => transactionTokens.some((transactionToken) => {
      const distance = getLevenshteinDistance(patientToken, transactionToken);
      const maxLength = Math.max(patientToken.length, transactionToken.length);
      return maxLength >= 4 && distance <= 1;
    }));
  };

  const getTransactionSearchNames = useCallback((transaction) => {
    const names = new Set();
    if (transaction?.item_name) names.add(String(transaction.item_name));
    return Array.from(names);
  }, []);

  const getTransactionCreatedDate = useCallback((transaction) => {
    const rawDate = transaction?.raw_square_data?.payment_date || transaction?.raw_square_data?.created_at || transaction?.created_date || transaction?.updated_date;
    if (!rawDate) return null;
    const parsed = new Date(rawDate);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed;
  }, []);

  const getTransactionFilterDate = useCallback((transaction) => {
    const parsedItem = parseSquareItemName(transaction?.item_name);
    if (parsedItem?.deliveryDate) {
      const parsedFromName = new Date(`${parsedItem.deliveryDate}T00:00:00`);
      if (!Number.isNaN(parsedFromName.getTime())) return parsedFromName;
    }
    return null;
  }, []);

  const getTransactionEffectiveDateString = useCallback((transaction) => {
    const parsed = getTransactionFilterDate(transaction);
    return parsed ? format(parsed, 'yyyy-MM-dd') : null;
  }, [getTransactionFilterDate]);

  // Build a map of locationId → [storeId, storeId, ...] for shared-location disambiguation
  const storeIdsByLocationId = useMemo(() => {
    const map = new Map();
    for (const store of stores) {
      if (!store?.id) continue;
      const config = getConfigForStore(store);
      if (!config?.square_location_id) continue;
      if (!map.has(config.square_location_id)) map.set(config.square_location_id, []);
      map.get(config.square_location_id).push(store.id);
    }
    return map;
  }, [stores, locationConfigs]);

  const findMatchingDeliveryForTransaction = useCallback((transaction, resolvedStoreId = null) => {
    const transactionAmountSet = getTransactionAmountSet(transaction);
    const transactionDate = getTransactionEffectiveDateString(transaction);
    const parsedItem = parseSquareItemName(transaction?.item_name);
    const patientName = parsedItem?.patientName || '';
    const txLocationId = transaction?.location_id || null;

    // O(1) lookup: try direct match by delivery_id first
    if (transaction.delivery_id) {
      const directMatch = lookupIndexes.deliveryById.get(transaction.delivery_id);
      if (directMatch) return directMatch;
    }

    // All store IDs valid for this transaction's location (handles shared location IDs)
    const validStoreIds = txLocationId ?
    new Set(storeIdsByLocationId.get(txLocationId) || []) :
    null;

    return (deliveries || []).find((delivery) => {
      if (!delivery) return false;
      if (transaction.delivery_id && delivery.id === transaction.delivery_id) return true;
      if (validStoreIds && validStoreIds.size > 0 && !validStoreIds.has(delivery.store_id)) return false;
      if (!amountSetsIntersect(getDeliveryPaymentAmountSet(delivery), transactionAmountSet)) return false;
      if (transactionDate && delivery.delivery_date === transactionDate) {
        if (!patientName) return true;
        const patient = lookupIndexes.resolvePatient(delivery);
        if (patient?.full_name && patientNamesMatch(patient.full_name, patientName)) return true;
        return true;
      }
      if (patientName) {
        const patient = lookupIndexes.resolvePatient(delivery);
        return !!(patient?.full_name && patientNamesMatch(patient.full_name, patientName));
      }
      return false;
    }) || null;
  }, [deliveries, getTransactionEffectiveDateString, storeIdsByLocationId]);

  const formatItemNameForDisplay = useCallback((deliveryDate, storeAbbreviation, patientName) => {
    const [, month, day] = String(deliveryDate || '').split('-');
    const mm = month?.padStart(2, '0') || '00';
    const dd = day?.padStart(2, '0') || '00';
    return `${mm}/${dd}(${storeAbbreviation || 'NA'})-${patientName || 'Unknown Patient'}`;
  }, []);

  const isTransferTransaction = (transaction) => {
    const label = `${transaction?.item_name || ''} ${transaction?.delivery_id || ''}`.toLowerCase();
    return transaction?.type === 'transfer' || label.includes('transfer') || label.includes('interstore') || label.includes('inter-store');
  };

  const confirmDelete = async () => {
    if (!itemToDelete) return;
    const noteText = collectNote.trim();
    if (!noteText) {
      toast.error('Please enter an explanation note before marking as collected.');
      return;
    }
    const trackingId = itemToDelete.catalog_object_id || itemToDelete.delivery_id;
    setDeletingId(trackingId);
    try {
      // Single backend call updates cod_payments AND delivery_notes together —
      // avoids a race where the realtime event from the cod_payments update
      // would overwrite a separately-saved delivery_notes with the stale value.
      let resultData = null;
      try {
        const res = await base44.functions.invoke('squareMarkDebit', {
          deliveryId: itemToDelete.delivery_id,
          catalogObjectId: itemToDelete.catalog_object_id || null,
          transactionId: itemToDelete.transaction_id || null,
          note: noteText,
        });
        // base44.functions.invoke returns the raw fetch Response; the function's
        // actual JSON payload sits under .data. Read delivery_notes from either layer
        // so the collected note reaches state + IDB (otherwise updatedNotes is always '').
        resultData = res?.data || res;
      } catch (err) {
        console.error('squareMarkDebit failed:', err);
        throw err;
      }

      // The backend returns the final delivery_notes; use it to update local state + IDB
      const updatedNotes = resultData?.delivery_notes || '';

      setCatalogItems((prev) => prev.filter((i) => i.catalog_object_id !== itemToDelete.catalog_object_id));
      setDeliveries((prev) => prev.map((delivery) =>
      delivery?.id === itemToDelete.delivery_id ?
      {
        ...delivery,
        cod_payments: [{ type: 'Debit', amount: Number(delivery.cod_total_amount_required || 0) }],
        delivery_notes: updatedNotes
      } :
      delivery
      ));

      // Write the combined update to IDB so it survives syncFromSquare merges
      try {
        const { offlineDB } = await import('@/components/utils/offlineDatabase');
        const idbRecord = await offlineDB.getById(offlineDB.STORES.DELIVERIES, itemToDelete.delivery_id);
        if (idbRecord) {
          await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [{
            ...idbRecord,
            cod_payments: [{ type: 'Debit', amount: Number(idbRecord.cod_total_amount_required || 0) }],
            delivery_notes: updatedNotes,
          }]);
        }
      } catch (idbErr) {
        console.error('Failed to write collection note to IDB:', idbErr);
      }

      // Owner fix (Sep 29 2026): a manual Collect used to fire a FULL syncFromSquare()
      // (Square API fetch + IDB replace-saves) every single time. But squareMarkDebit
      // already did everything server-side — cod_payments + note on the delivery, the
      // Square catalog item deleted (squareDeleteCodItem), bookkeeping rows cleaned.
      // The only missing piece is mirroring that cleanup in local IDB; then
      // runReconcile() (IDB-only) rebuilds every list with ZERO Square API calls.
      try {
        const { offlineDB } = await import('@/components/utils/offlineDatabase');
        const nowIso = new Date().toISOString();
        const catRecords = (await offlineDB.getAll(offlineDB.STORES.SQUARE_CATALOG_ITEMS)) || [];
        const staleCat = catRecords.filter((r) => r && (
          (itemToDelete.delivery_id && r.delivery_id === itemToDelete.delivery_id) ||
          (itemToDelete.catalog_object_id && (r.id === itemToDelete.catalog_object_id || r.square_catalog_object_id === itemToDelete.catalog_object_id))
        ));
        if (staleCat.length > 0) {
          await Promise.all(staleCat.map((r) => offlineDB.deleteRecord(offlineDB.STORES.SQUARE_CATALOG_ITEMS, r.id).catch(() => null)));
          console.log(`[SquareManagement] Collect: removed ${staleCat.length} local catalog bookkeeping row(s)`);
        }
        // Mirror squareDeleteCodItem's tx marking (status 'cancelled' for collected_debit)
        // so the row settles as Collected exactly like a full sync left it.
        const txRecords = (await offlineDB.getAll(offlineDB.STORES.SQUARE_TRANSACTIONS)) || [];
        const relatedTxs = txRecords.filter((t) => t && (
          (itemToDelete.delivery_id && t.delivery_id === itemToDelete.delivery_id) ||
          (itemToDelete.catalog_object_id && t.square_catalog_object_id === itemToDelete.catalog_object_id) ||
          (itemToDelete.transaction_id && t.id === itemToDelete.transaction_id)
        ));
        if (relatedTxs.length > 0) {
          await offlineDB.bulkSave(offlineDB.STORES.SQUARE_TRANSACTIONS, relatedTxs.map((t) => ({
            ...t,
            status: 'cancelled',
            raw_square_data: { ...(t.raw_square_data || {}), deleted_at: nowIso, deleted_reason: 'collected_debit' },
          })));
          console.log(`[SquareManagement] Collect: marked ${relatedTxs.length} related tx row(s) cancelled locally`);
        }
      } catch (idbCleanupErr) {
        console.error('Collect: local IDB cleanup failed (lists will settle on next regular sync):', idbCleanupErr);
      }

      toast.success('Marked as collected');
      setItemToDelete(null);
      setCollectNote('');
      setDeletingId(null);
      // IDB-only list rebuild — no Square API fetch, no full sync cycle
      await runReconcile();
    } catch (err) {
      console.error('Collect failed:', err);
      toast.error('Failed to mark collected: ' + err.message);
      setDeletingId(null);
    }
  };

  // ── ARCHIVE COD (Oct 1 2026) ────────────────────────────────────────────
  // Sets the delivery's COD collection type to Archived (write-off): the Square
  // catalog item is deleted (never re-created), the fixed driver note
  // "This Deliveries COD has been Archived." is appended, and the COD moves to
  // the ARCHIVED section at the bottom of the list — excluded from all totals.
  const confirmArchive = async () => {
    if (!itemToArchive?.delivery_id) return;
    const trackingId = itemToArchive.catalog_object_id || itemToArchive.delivery_id;
    setDeletingId(trackingId);
    try {
      // Single backend call (squareMarkDebit with codType 'Archived') updates
      // cod_payments + delivery_notes atomically AND deletes the Square catalog
      // item + bookkeeping server-side.
      let resultData = null;
      try {
        const res = await base44.functions.invoke('squareMarkDebit', {
          deliveryId: itemToArchive.delivery_id,
          catalogObjectId: itemToArchive.catalog_object_id || null,
          transactionId: itemToArchive.transaction_id || null,
          codType: 'Archived',
          note: 'This Deliveries COD has been Archived.'
        });
        resultData = res?.data || res;
      } catch (err) {
        console.error('squareMarkDebit (Archive) failed:', err);
        throw err;
      }
      const updatedNotes = resultData?.delivery_notes || '';

      // Mirror into local state (same pattern as the Collect flow)
      setCatalogItems((prev) => prev.filter((i) => !(i.delivery_id === itemToArchive.delivery_id || (itemToArchive.catalog_object_id && i.catalog_object_id === itemToArchive.catalog_object_id))));
      setDeliveries((prev) => prev.map((delivery) =>
      delivery?.id === itemToArchive.delivery_id ?
      {
        ...delivery,
        cod_payments: [{ type: 'Archived', amount: Number(delivery.cod_total_amount_required || 0) }],
        delivery_notes: updatedNotes
      } :
      delivery
      ));

      // IDB mirrors so the changes survive sync merges
      try {
        const { offlineDB } = await import('@/components/utils/offlineDatabase');
        const idbRecord = await offlineDB.getById(offlineDB.STORES.DELIVERIES, itemToArchive.delivery_id);
        const stateRecord = (deliveries || []).find((d) => d?.id === itemToArchive.delivery_id) || null;
        const baseRecord = idbRecord || stateRecord;
        if (baseRecord) {
          await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [{
            ...baseRecord,
            cod_payments: [{ type: 'Archived', amount: Number(baseRecord.cod_total_amount_required || 0) }],
            delivery_notes: updatedNotes,
          }]);
        }
        const catRecords = (await offlineDB.getAll(offlineDB.STORES.SQUARE_CATALOG_ITEMS)) || [];
        const staleCat = catRecords.filter((r) => r && (
          r.delivery_id === itemToArchive.delivery_id ||
          (itemToArchive.catalog_object_id && (r.id === itemToArchive.catalog_object_id || r.square_catalog_object_id === itemToArchive.catalog_object_id))
        ));
        if (staleCat.length > 0) {
          await Promise.all(staleCat.map((r) => offlineDB.deleteRecord(offlineDB.STORES.SQUARE_CATALOG_ITEMS, r.id).catch(() => null)));
          console.log(`[SquareManagement] Archive: removed ${staleCat.length} local catalog row(s)`);
        }
        const txRecords = (await offlineDB.getAll(offlineDB.STORES.SQUARE_TRANSACTIONS)) || [];
        const relatedTxs = txRecords.filter((t) => t && (
          t.delivery_id === itemToArchive.delivery_id ||
          (itemToArchive.catalog_object_id && t.square_catalog_object_id === itemToArchive.catalog_object_id)
        ));
        if (relatedTxs.length > 0) {
          const nowIso = new Date().toISOString();
          await offlineDB.bulkSave(offlineDB.STORES.SQUARE_TRANSACTIONS, relatedTxs.map((t) => ({
            ...t,
            status: 'cancelled',
            raw_square_data: { ...(t.raw_square_data || {}), deleted_at: nowIso, deleted_reason: 'cod_archived' },
          })));
        }
      } catch (idbErr) {
        console.error('Archive: local IDB cleanup failed (lists settle on next sync):', idbErr);
      }

      toast.success('COD archived');
      setItemToArchive(null);
      setDeletingId(null);
      // IDB-only list rebuild — the ARCHIVED section picks the row up
      await runReconcile();
    } catch (err) {
      console.error('Archive failed:', err);
      toast.error('Failed to archive COD: ' + err.message);
      setDeletingId(null);
    }
  };

  // ── UNARCHIVE COD (Oct 1 2026) ──────────────────────────────────────────
  // Reverses an Archive: strips the Archived payment (back to outstanding cash
  // COD status), stamps cod_unarchived_at so the row stays visible past the
  // 90-day window, and recreates the Square catalog item so it reappears in
  // NOT COLLECTED.
  const confirmUnarchive = async () => {
    if (!itemToUnarchive?.delivery_id) return;
    setDeletingId(itemToUnarchive.delivery_id);
    try {
      let resultData = null;
      try {
        const res = await base44.functions.invoke('squareMarkDebit', {
          deliveryId: itemToUnarchive.delivery_id,
          codType: 'Unarchive',
          note: 'This Deliveries COD has been Unarchived and returned to Cash status.'
        });
        resultData = res?.data || res;
      } catch (err) {
        console.error('squareMarkDebit (Unarchive) failed:', err);
        throw err;
      }
      const updatedNotes = resultData?.delivery_notes || '';
      const unarchivedAt = new Date().toISOString();

      // Recreate the Square catalog item (direct frontend call — backend
      // cross-function invoke does not forward auth). Pass the amount explicitly;
      // the function resolves patient/store/date from the delivery itself.
      let createResult = null;
      try {
        const createRes = await base44.functions.invoke('squareCreateCodItem', {
          deliveryId: itemToUnarchive.delivery_id,
          codAmount: itemToUnarchive.cod_amount
        });
        createResult = createRes?.data || createRes;
        if (createResult?.skipped) {
          console.warn('Catalog item creation skipped:', createResult?.reason);
        }
      } catch (err) {
        console.error('squareCreateCodItem (Unarchive) failed — delivery is unarchived; item can be recreated by Sync/Reconcile:', err);
      }

      // Recreated catalog item → local state + IDB so it shows in NOT COLLECTED
      // immediately (runReconcile rebuilds from IDB; the regular Sync replaces
      // it with the canonical server row).
      if (createResult?.success && !createResult?.skipped && createResult?.catalogObjectId) {
        try {
          const deliveryRecord = (deliveries || []).find((d) => d?.id === itemToUnarchive.delivery_id) || null;
          const store = (stores || []).find((st) => st?.id === (deliveryRecord?.store_id || null)) || null;
          const config = getConfigForStore(store) || null;
          const newCatalogRow = {
            id: createResult.catalogObjectId,
            catalog_object_id: createResult.catalogObjectId,
            name: createResult.itemName,
            item_name: createResult.itemName,
            price_dollars: Number(itemToUnarchive.cod_amount || deliveryRecord?.cod_total_amount_required || 0),
            amount: Number(itemToUnarchive.cod_amount || deliveryRecord?.cod_total_amount_required || 0),
            delivery_id: itemToUnarchive.delivery_id,
            location_id: config?.square_location_id || null,
            store_id: deliveryRecord?.store_id || null,
            delivery_date: deliveryRecord?.delivery_date || null,
            status: 'pending',
            description: `COD for ${deliveryRecord?.patient_name || 'patient'} | Delivery ${itemToUnarchive.delivery_id}`
          };
          setCatalogItems((prev) => (prev || []).some((i) => (i?.id || i?.catalog_object_id) === newCatalogRow.id) ? prev : [...(prev || []), newCatalogRow]);
          const { offlineDB } = await import('@/components/utils/offlineDatabase');
          await offlineDB.bulkSave(offlineDB.STORES.SQUARE_CATALOG_ITEMS, [newCatalogRow]);
        } catch (catalogErr) {
          console.error('Unarchive: local catalog row add failed (settles on next Sync):', catalogErr);
        }
      }

      // Local state mirror: back to outstanding (no cod_payments) + visibility stamp
      setDeliveries((prev) => prev.map((delivery) =>
      delivery?.id === itemToUnarchive.delivery_id ?
      {
        ...delivery,
        cod_payments: (Array.isArray(delivery.cod_payments) ? delivery.cod_payments : []).filter((p) => String(p?.type || '').toLowerCase() !== 'archived'),
        cod_unarchived_at: unarchivedAt,
        delivery_notes: updatedNotes
      } :
      delivery
      ));

      // IDB mirror so the change survives sync merges
      try {
        const { offlineDB } = await import('@/components/utils/offlineDatabase');
        const idbRecord = await offlineDB.getById(offlineDB.STORES.DELIVERIES, itemToUnarchive.delivery_id);
        const stateRecord = (deliveries || []).find((d) => d?.id === itemToUnarchive.delivery_id) || null;
        const baseRecord = idbRecord || stateRecord;
        if (baseRecord) {
          await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [{
            ...baseRecord,
            cod_payments: (Array.isArray(baseRecord.cod_payments) ? baseRecord.cod_payments : []).filter((p) => String(p?.type || '').toLowerCase() !== 'archived'),
            cod_unarchived_at: unarchivedAt,
            delivery_notes: updatedNotes,
          }]);
        }
      } catch (idbErr) {
        console.error('Unarchive: local IDB update failed (settles on next sync):', idbErr);
      }

      toast.success('COD unarchived');
      setItemToUnarchive(null);
      setDeletingId(null);
      // IDB-only list rebuild — the row moves back into NOT COLLECTED
      await runReconcile();
    } catch (err) {
      console.error('Unarchive failed:', err);
      toast.error('Failed to unarchive COD: ' + err.message);
      setDeletingId(null);
    }
  };

  // ═════════════════════════════════════════════════════════════════
  // UNIFIED INDEX: Build all Map indexes in a single pass to enable O(1)
  // lookups instead of O(N) .find() calls inside render loops.
  // ═════════════════════════════════════════════════════════════════
  const lookupIndexes = useMemo(() => {
    // Patient lookups: by id and by patient_id
    const patientById = new Map();
    const patientByPid = new Map();
    for (const p of (patients || [])) {
      if (p?.id) patientById.set(p.id, p);
      if (p?.patient_id) patientByPid.set(p.patient_id, p);
    }
    const resolvePatient = (delivery) => {
      if (!delivery?.patient_id) return null;
      return patientById.get(delivery.patient_id) || patientByPid.get(delivery.patient_id) || null;
    };

    // Store lookups: by id
    const storeById = new Map();
    for (const s of (stores || [])) {
      if (s?.id) storeById.set(s.id, s);
    }

    // Transaction lookups: by delivery_id, by catalog_object_id, by order::line key.
    // REAL-tx guard (owner report, Sep 30 2026): rows WITHOUT a square_transaction_id
    // are our own BOOKKEEPING pending records written at catalog-item creation
    // (they carry the item's exact id/name/amount + delivery_id). They are not
    // Square transactions and must never satisfy a "collected?" lookup — that was
    // the 04/06(BD)-Therese/Emile Brochu false "Collected": its bookkeeping row
    // matched by delivery_id with zero date/amount checks. OPEN-order matches
    // (store ringing now) DO carry a square_transaction_id, so they still count.
    const isRealSquareTx = (tx) => !!(tx?.square_transaction_id && String(tx.square_transaction_id).trim());
    // OWNER RULE (Nov 18 2026): only a COMPLETED Square payment means a COD is
    // collected. Cash the driver took (no Square record yet) is uncollected, and a
    // collection that was later REFUNDED goes back to uncollected — it must never
    // count as collected just because a refunded row still exists.
    // A row carrying refunded_at is void forever, even if a later payments sync
    // rewrites its status back to 'completed' (the refunded Nov 5 ring kept its
    // transaction id and kept the Oct 28 COD looking collected).
    const isCollectedTx = (tx) => !!tx && String(tx?.status || '').toLowerCase() === 'completed' && isRealSquareTx(tx) && !tx?.refunded_at;
    const txByDeliveryId = new Map();
    const txByCatalogObjId = new Map();
    const txByKey = new Map();
    // Also build a settled set for fast "is collected?" checks
    const settledTxCatalogIds = new Set();
    const settledTxDeliveryIds = new Set();
    // A LIVE pending row means the COD item is still on the register counter —
    // the delivery is NOT settled. Without this, an old ring that was refunded
    // (owner report Nov 19 2026, Amanda Klymchuk Oct 28 $10.64: rung by mistake
    // on Nov 5, refunded Nov 18, item rebuilt in Square) left the rebuilt item
    // hidden here forever while the balances page showed it.
    const pendingTxDeliveryIds = new Set();
    // And a signature index for amount+name fallback matching
    const txByAmountName = new Map(); // key: amountCents::lowercaseitemName → tx
    for (const tx of (allTransactions || [])) {
      if (!tx) continue;
      const realTx = isRealSquareTx(tx);
      if (tx.delivery_id && realTx) txByDeliveryId.set(tx.delivery_id, tx);
      if (tx.square_catalog_object_id && realTx) {
        txByCatalogObjId.set(tx.square_catalog_object_id, tx);
        if (String(tx.status || '').toLowerCase() === 'completed') {
          settledTxCatalogIds.add(tx.square_catalog_object_id);
        }
      }
      const orderKey = `${tx?.square_transaction_id || ''}::${tx?.raw_square_data?.line_item_uid || ''}`;
      if (orderKey !== '::') txByKey.set(orderKey, tx);
      if (String(tx.status || '').toLowerCase() === 'pending' && tx.delivery_id) {
        pendingTxDeliveryIds.add(String(tx.delivery_id));
      }
      if (String(tx.status || '').toLowerCase() === 'completed' && tx.delivery_id) {
        settledTxDeliveryIds.add(tx.delivery_id);
      }
      // Amount+name signature for fallback matching
      const amtC = Math.round(Number(tx.amount || 0) * 100);
      const nameLower = String(tx.item_name || '').toLowerCase().trim();
      if (amtC > 0 && nameLower) {
        txByAmountName.set(`${amtC}::${nameLower}`, tx);
      }
    }
    // A rebuilt COD item (pending) outranks an older completed ring.
    for (const did of pendingTxDeliveryIds) settledTxDeliveryIds.delete(did);

    // Catalog item lookups: by delivery_id, by catalog_object_id
    const catalogByDeliveryId = new Map();
    const catalogByObjId = new Map();
    for (const ci of (catalogItems || [])) {
      if (ci?.delivery_id) catalogByDeliveryId.set(ci.delivery_id, ci);
      const oid = ci?.catalog_object_id || ci?.id;
      if (oid) catalogByObjId.set(oid, ci);
    }

    // Delivery lookups: by id
    const deliveryById = new Map();
    for (const d of (deliveries || [])) {
      if (d?.id) deliveryById.set(d.id, d);
    }

    // LocationConfig lookups: by square_location_id, by store_name, by id
    const configByLocationId = new Map();
    const configByStoreName = new Map();
    const configById = new Map();
    for (const c of (locationConfigs || [])) {
      if (c?.square_location_id) configByLocationId.set(c.square_location_id, c);
      if (c?.store_name) configByStoreName.set(c.store_name, c);
      if (c?.id) configById.set(c.id, c);
    }

    return {
      patientById, patientByPid, resolvePatient,
      storeById,
      isCollectedTx,
      txByDeliveryId, txByCatalogObjId, txByKey, txByAmountName,
      settledTxCatalogIds, settledTxDeliveryIds,
      catalogByDeliveryId, catalogByObjId,
      deliveryById,
      configByLocationId, configByStoreName, configById,
    };
  }, [patients, stores, allTransactions, catalogItems, deliveries, locationConfigs]);

  const selectedDriverUserIds = useMemo(() => {
    if (selectedDriverFilter && selectedDriverFilter !== 'all') {
      const selectedDriver = drivers.find((driver) => driver?.id === selectedDriverFilter);
      const result = new Set(selectedDriver?.user_id ? [selectedDriver.user_id] : []);
      selectedDriverUserIdsRef.current = result;
      return result;
    }
    const result = new Set((drivers || []).map((driver) => driver?.user_id).filter(Boolean));
    selectedDriverUserIdsRef.current = result;
    return result;
  }, [drivers, selectedDriverFilter]);

  const filteredCatalogItems = useMemo(() => {
    if (!currentUser) return [];
    let items = [];
    if (selectedDriverFilter && selectedDriverFilter !== 'all') {
      // Filter by the driver assigned to the linked delivery (not by Square location)
      if (selectedDriverUserIds.size === 0) {
        items = [];
      } else {
        items = catalogItems.filter((item) => {
          const linkedDelivery = item.delivery_id ? deliveries.find((d) => d?.id === item.delivery_id) : null;
          return linkedDelivery?.driver_id && selectedDriverUserIds.has(linkedDelivery.driver_id);
        });
      }
    } else {
      items = catalogItems;
    }

    const { settledTxCatalogIds, settledTxDeliveryIds, deliveryById } = lookupIndexes;

    items = items.filter((item) => {
      const linkedDelivery = deliveryById.get(item.delivery_id);
      if (linkedDelivery?.status === 'pending') return false;
      // Durable collected stamp: purge-on-collection deleted the settled tx
      // rows, so transactions can't prove collection for these — the Delivery
      // flag is the authority. Without this, collected CODs with leftover
      // catalog items show as uncollected forever.
      if (linkedDelivery?.cod_confirmed_collected) return false;
      // Direct match by catalog object ID or delivery_id against settled transactions
      const catalogObjId = item.catalog_object_id || item.id;
      if (catalogObjId && settledTxCatalogIds.has(catalogObjId)) return false;
      if (item.delivery_id && settledTxDeliveryIds.has(item.delivery_id)) return false;
      const soldInSquare = hasBeenSoldInSquare(item);
      return !item.is_sold && !soldInSquare;
    });

    return items.sort((a, b) => {
      const aDrivers = getDriversForLocation(a.location_id).sort((d1, d2) => (d1.sort_order ?? Infinity) - (d2.sort_order ?? Infinity));
      const bDrivers = getDriversForLocation(b.location_id).sort((d1, d2) => (d1.sort_order ?? Infinity) - (d2.sort_order ?? Infinity));
      const aFirstDriverOrder = aDrivers[0]?.sort_order ?? Infinity;
      const bFirstDriverOrder = bDrivers[0]?.sort_order ?? Infinity;
      if (aFirstDriverOrder !== bFirstDriverOrder) return aFirstDriverOrder - bFirstDriverOrder;
      if (a.name !== b.name) return a.name.localeCompare(b.name);
      const aConfig = locationConfigs.find((c) => c.square_location_id === a.location_id);
      const bConfig = locationConfigs.find((c) => c.square_location_id === b.location_id);
      const aStore = getStoreForConfig(aConfig);
      const bStore = getStoreForConfig(bConfig);
      const aStoreName = aStore?.name || aConfig?.name || '';
      const bStoreName = bStore?.name || bConfig?.name || '';
      return aStoreName.localeCompare(bStoreName);
    });
  }, [catalogItems, currentUser, selectedDriverFilter, locationConfigs, drivers, soldCatalogItems, deliveries, stores, lookupIndexes, selectedDriverUserIds]);

  const lookbackStart = useMemo(() => {
    const date = new Date();
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - Number(selectedDaysRange || 90) + 1);
    return date;
  }, [selectedDaysRange]);

  // Ceiling: deliveries dated after today should never appear in COD views
  const todayDateString = useMemo(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }, []);

  const activeCityIds = useMemo(() => {
    const source = currentAppUser || currentUser;
    if (Array.isArray(source?.city_ids) && source.city_ids.length > 0) return source.city_ids.filter(Boolean);
    return source?.city_id ? [source.city_id] : [];
  }, [currentAppUser, currentUser]);

  // Stores that have a matching SquareLocationConfig (by name OR legacy square_location_config_id)
  const storesWithSquareLocationIds = useMemo(() => stores.filter((store) => {
    if (!store?.id || !store?.name) return false;
    return locationConfigs.some((c) =>
    c?.store_name === store.name ||
    store.square_location_config_id && c?.id === store.square_location_config_id
    );
  }), [stores, locationConfigs]);

  const availableStoresForFilter = useMemo(() => {
    const cityFilteredStores = activeCityIds.length > 0 ?
    storesWithSquareLocationIds.filter((store) => activeCityIds.includes(store?.city_id)) :
    storesWithSquareLocationIds;
    const effectiveStores = cityFilteredStores.length > 0 ? cityFilteredStores : storesWithSquareLocationIds;
    return [...effectiveStores].sort((a, b) => (a?.sort_order ?? Infinity) - (b?.sort_order ?? Infinity));
  }, [storesWithSquareLocationIds, activeCityIds]);

  const visibleStoreIds = useMemo(() => {
    const scopedStores = selectedStoreFilter && selectedStoreFilter !== 'all' ?
    availableStoresForFilter.filter((store) => store?.id === selectedStoreFilter) :
    availableStoresForFilter;
    const result = new Set(scopedStores.map((store) => store?.id).filter(Boolean));
    visibleStoreIdsRef.current = result;
    return result;
  }, [availableStoresForFilter, selectedStoreFilter]);

  // Config IDs for visible stores (resolved by name match OR legacy ID)
  const visibleSquareLocationConfigIds = useMemo(() => new Set(
    storesWithSquareLocationIds.
    filter((store) => visibleStoreIds.has(store?.id)).
    map((store) =>
    locationConfigs.find((c) => c?.store_name === store.name)?.id ||
    locationConfigs.find((c) => c?.id === store.square_location_config_id)?.id
    ).
    filter(Boolean)
  ), [storesWithSquareLocationIds, visibleStoreIds, locationConfigs]);

  const visibleLocationIds = useMemo(() => new Set(
    locationConfigs.
    filter((lc) => visibleSquareLocationConfigIds.has(lc?.id)).
    map((lc) => lc?.square_location_id).
    filter(Boolean)
  ), [locationConfigs, visibleSquareLocationConfigIds]);

  // Resolve the driver color (same palette as dashboard) for a given driver_id or driver user_id
  const getDriverColorForId = useCallback((driverId) => {
    if (!driverId) return null;
    const driver = drivers.find((d) => d?.user_id === driverId || d?.id === driverId);
    return driver?.user_name ? generateDriverColor(driver.user_name) : null;
  }, [drivers]);

  // One memo builds BOTH row sets from the same filters:
  //  - filteredDeliveryRows: active COD deliveries (archived excluded everywhere)
  //  - archivedDeliveryRows: archived CODs — rendered only in the ARCHIVED section
  //    at the bottom of the list, excluded from all totals.
  const deliveryRowSets = useMemo(() => {
    const matchesBaseFilters = (delivery, opts) => {
      const skipDateWindow = !!(opts && opts.skipDateWindow);
      if (!delivery) return false;
      // RULE: Failed deliveries are exempt from the Square COD Deliveries tab list,
      // Reconcile flow, and Square Catalog update path. Cancelled and pending are
      // also excluded — they never reached active delivery status.
      if (['failed', 'cancelled', 'pending'].includes(delivery.status)) return false;
      // Exclude future-dated deliveries — not yet assigned/accepted
      if (delivery.delivery_date && delivery.delivery_date > todayDateString) return false;
      // Only show deliveries for stores that have a Square location config
      const deliveryStore = stores.find((s) => s?.id === delivery.store_id);
      const deliveryConfig = getConfigForStore(deliveryStore);
      if (!deliveryConfig?.id || !visibleSquareLocationConfigIds.has(deliveryConfig.id)) return false;
      // Store filter: if a specific store is selected, filter by it
      if (selectedStoreFilter && selectedStoreFilter !== 'all') {
        if (delivery.store_id !== selectedStoreFilter) return false;
      }
      if (skipDateWindow) {
        // ARCHIVED rows: show ALL of them, even beyond the 90-day window.
      } else {
        const deliveryDate = delivery.delivery_date ? new Date(`${String(delivery.delivery_date).slice(0, 10)}T00:00:00`) : null;
        // Unarchived CODs (cod_unarchived_at stamp) always stay visible past the
        // 90-day window so they can show in NOT COLLECTED again.
        if (!(deliveryDate instanceof Date) || Number.isNaN(deliveryDate.getTime()) || (deliveryDate < lookbackStart && !delivery.cod_unarchived_at)) return false;
      }
      if (selectedDriverFilter === 'all') return true;
      if (selectedDriverUserIds.size === 0) return false;
      return selectedDriverUserIds.has(delivery.driver_id);
    };
    const buildRows = (list) => list.
    sort((a, b) => String(b.delivery_date || '').localeCompare(String(a.delivery_date || ''))).
    map((delivery) => {
      const patient = lookupIndexes.resolvePatient(delivery);
      const store = lookupIndexes.storeById.get(delivery.store_id);
      const config = getConfigForStore(store);
      const linkedCatalog = lookupIndexes.catalogByDeliveryId.get(delivery.id);
      const resolvedLocationId = config?.square_location_id || null;

      // O(1) lookup: try direct match by delivery_id first
      let matchingTx = lookupIndexes.txByDeliveryId.get(delivery.id) || null;
      if (matchingTx && !lookupIndexes.isCollectedTx(matchingTx)) matchingTx = null;
      if (matchingTx && !lookupIndexes.isCollectedTx(matchingTx)) matchingTx = null;

      // Fallback: scan transactions only if no direct match (much smaller scope)
      if (!matchingTx) {
        const deliveryAmountSet = getDeliveryPaymentAmountSet(delivery);
        const patientName = patient?.full_name || '';
        const deliveryStoreAbbr = String(store?.abbreviation || '').trim().toLowerCase();
        matchingTx = (allTransactions || []).find((tx) => {
          if (!tx || tx.type !== 'collection') return false;
          if (String(tx?.status || '').toLowerCase() !== 'completed') return false;
          if (!(tx?.square_transaction_id && String(tx.square_transaction_id).trim())) return false; // bookkeeping pending rows are NOT Square transactions
          if (tx.delivery_id && tx.delivery_id === delivery.id) return true;
          // Retained tx history is 6 months deep: an old same-patient/same-amount
          // tx is NOT this delivery's collection. A POS ring happens within days
          // of the delivery — require date proximity for every fuzzy fallback path.
          const txParsed = parseSquareItemName(String(tx.item_name || ''));
          const txDateStr = txParsed?.deliveryDate || String(tx.raw_square_data?.payment_date || tx.raw_square_data?.order_created_at || '').slice(0, 10) || null;
          if (txDateStr && delivery.delivery_date) {
            const dayDiff = Math.abs(new Date(`${txDateStr.slice(0, 10)}T00:00:00`) - new Date(`${String(delivery.delivery_date).slice(0, 10)}T00:00:00`)) / 86400000;
            if (!Number.isFinite(dayDiff) || dayDiff > 10) return false;
          }
          const txSearchText = String(tx.item_name || tx.raw_square_data?.note || tx.raw_square_data?.notes || '').trim();
          const nameMatches = !!(patientName && txSearchText && patientNamesMatch(patientName, txSearchText));
          const txAmountSet = getTransactionAmountSet(tx);
          const amountsMatch = amountSetsIntersect(deliveryAmountSet, txAmountSet);
          if (amountsMatch && nameMatches) return true;
          if (!amountsMatch) return false;
          const parsed = parseSquareItemName(String(tx.item_name || ''));
          const txDate = parsed?.deliveryDate || null;
          const txStoreAbbr = String(parsed?.storeAbbr || '').trim().toLowerCase();
          const abbrMatches = !!deliveryStoreAbbr && (txStoreAbbr === deliveryStoreAbbr || String(tx.item_name || '').toLowerCase().includes(deliveryStoreAbbr));
          if (txDate === delivery.delivery_date && (abbrMatches || nameMatches || tx.location_id === resolvedLocationId)) return true;
          if (abbrMatches && nameMatches) return true;
          return false;
        }) || null;
      }
      // cod_confirmed_collected survives even after squareGetCodData2's 5a purge
      // deletes the matching SquareTransaction row — without this, purged confirmed
      // collections show as "Not Collected" here forever.
      const hasMatch = !!matchingTx || !!delivery.cod_confirmed_collected;
      // OWNER RULE (Dec 18 2026): a refund that is only REQUESTED reads
      // 'Refunding' (orange on the badge) — the money is still swiped on the
      // card until the COD is marked Refunded on the Balances page.
      const _refundPending = !!delivery?.cod_refund_requested && !String(delivery?.cod_refunded_at || '');
      const collectionType = _refundPending ? 'Refunding' :
      Array.isArray(delivery?.cod_payments) && delivery.cod_payments.length > 0 ?
      Array.from(new Set(delivery.cod_payments.map((payment) => payment?.type).filter(Boolean))).join(', ') :
      null;

      return {
        id: delivery.id,
        key: `${delivery.id || 'delivery'}|${resolvedLocationId || '--'}|${delivery.delivery_date || 'no-date'}`,
        rawDelivery: delivery,
        amountSet: getDeliveryPaymentAmountSet(delivery),
        rawStoreId: delivery.store_id || null,
        itemName: patient?.full_name || delivery.delivery_id || delivery.stop_id || 'Unknown Delivery',
        amount: Number(delivery.cod_total_amount_required || 0),
        storeName: store?.name || 'Unknown',
        locationId: resolvedLocationId || '--',
        catalogId: linkedCatalog?.catalog_object_id || '--',
        transactionId: matchingTx?.square_payment_id || matchingTx?.square_transaction_id || matchingTx?.id || '--',
        deliveryDate: delivery.delivery_date,
        collectionType,
        patientName: patient?.full_name || delivery.patient_name || null,
        subtext: delivery.driver_name || null,
        driverColor: getDriverColorForId(delivery.driver_id),
        actions: isArchivedDelivery(delivery) ?
        <div className="flex items-center gap-1">
        <Button variant="secondary" size="sm" className="border border-blue-300 bg-blue-100 text-blue-800 hover:bg-blue-100 dark:border-blue-700 dark:bg-blue-900/40 dark:text-blue-300">Archived</Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={(e) => {
            e.stopPropagation();
            setItemToUnarchive({ name: patient?.full_name || delivery.delivery_id || 'this COD', delivery_id: delivery.id, cod_amount: Number(delivery.cod_total_amount_required || 0) });
          }}
          disabled={deletingId === delivery.id}
          className="rounded-lg border border-slate-300 bg-white text-slate-700 shadow-sm hover:bg-slate-50 hover:border-slate-400 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800/20">
          {deletingId === delivery.id ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Unarchive'}
        </Button>
        </div> :
        hasMatch ?
        <Button variant="secondary" size="sm" className="border border-emerald-300 bg-emerald-100 text-emerald-800 hover:bg-emerald-100 dark:border-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">Collected</Button> :
        delivery.status === 'pending' ?
        <Button variant="secondary" size="sm" className="border border-slate-300 bg-slate-100 text-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-400">Pending Pickup</Button> :
        <Button variant="secondary" size="sm" className="border border-amber-300 bg-amber-100 text-amber-800 hover:bg-amber-100 dark:border-amber-700 dark:bg-amber-900/40 dark:text-amber-300 leading-tight h-auto py-1 text-center whitespace-normal"><span>Not<br />Collected</span></Button>
      };
    });

    const dedupeRows = (rows) => {
      const seenRowKeys = new Set();
      return rows.filter((row) => {
        const rowKey = row.key || row.id;
        if (seenRowKeys.has(rowKey)) return false;
        seenRowKeys.add(rowKey);
        return true;
      });
    };
    const codCandidates = (deliveries || []).filter((d) => d && Number(d.cod_total_amount_required || 0) > 0);
    return {
      filteredDeliveryRows: dedupeRows(buildRows(codCandidates.filter((delivery) => !isArchivedDelivery(delivery) && matchesBaseFilters(delivery)))),
      archivedDeliveryRows: dedupeRows(buildRows(codCandidates.filter((delivery) => isArchivedDelivery(delivery) && matchesBaseFilters(delivery, { skipDateWindow: true }))))
    };
  }, [deliveries, lookbackStart, todayDateString, selectedDriverFilter, selectedDriverUserIds, patients, stores, locationConfigs, catalogItems, allTransactions, visibleSquareLocationConfigIds, getDriverColorForId]);
  const { filteredDeliveryRows, archivedDeliveryRows } = deliveryRowSets;

  const isCardSaleTransaction = useCallback((transaction) => {
    if (!transaction || isTransferTransaction(transaction)) return false;
    if (transaction?.type && transaction.type !== 'collection') return false;
    const status = String(transaction?.status || '').toLowerCase();
    if (!['completed', 'pending'].includes(status)) return false;
    const orderState = String(transaction?.raw_square_data?.order_state || '').toUpperCase();
    if (orderState && !['COMPLETED', 'OPEN'].includes(orderState)) return false;
    return true;
  }, []);

  const filteredTransactionRows = useMemo(() => {
    const dedupedTransactions = [];
    const seenTransactionKeys = new Set();

    (allTransactions || []).
    filter((transaction) => {
      if (!isCardSaleTransaction(transaction)) return false;
      // Always apply date filter — use item-name date first, fall back to created_date
      const transactionDate = getTransactionFilterDate(transaction) || (
      transaction?.created_date ? new Date(transaction.created_date) : null) || (
      transaction?.raw_square_data?.payment_date ? new Date(transaction.raw_square_data.payment_date) : null);
      if (!transactionDate || transactionDate < lookbackStart) return false;

      const config = locationConfigs.find((c) => c?.square_location_id === transaction.location_id);
      // Check visibility: config found by location_id OR store resolved from config.store_name
      const configStoreVisible = config ? visibleSquareLocationConfigIds.has(config.id) : false;
      const locationIsVisible = configStoreVisible;
      const matchedDeliveryForFilter = !locationIsVisible || selectedDriverFilter && selectedDriverFilter !== 'all' ?
      findMatchingDeliveryForTransaction(transaction, transaction.store_id || null) :
      null;
      if (!locationIsVisible) {
        // Fallback: try resolving store from transaction.store_id, matched delivery, or config.store_name
        const matchedStore = stores.find((s) => s?.id === transaction.store_id) || (
        matchedDeliveryForFilter ? stores.find((s) => s?.id === matchedDeliveryForFilter.store_id) : null) ||
        getStoreForConfig(config) ||
        null;
        const matchedConfig = config || getConfigForStore(matchedStore);
        if (!matchedConfig?.id || !visibleSquareLocationConfigIds.has(matchedConfig.id)) return false;
      }

      // Filter by the store the matched delivery is actually assigned to (not Square Location ID)
      if (selectedStoreFilter && selectedStoreFilter !== 'all') {
        const matchedDelivery = matchedDeliveryForFilter || findMatchingDeliveryForTransaction(transaction, transaction.store_id || null);
        if (!matchedDelivery || matchedDelivery.store_id !== selectedStoreFilter) return false;
      }

      if (selectedDriverFilter && selectedDriverFilter !== 'all') {
        if (selectedDriverUserIds.size === 0) return false;
        const matchedDriverId = transaction.driver_id || matchedDeliveryForFilter?.driver_id || null;
        return matchedDriverId ? selectedDriverUserIds.has(matchedDriverId) : false;
      }

      return true;
    }).
    forEach((transaction) => {
      const effectiveDate = getTransactionEffectiveDateString(transaction) || 'unknown-date';
      const amountCents = Math.round(Number(transaction.amount || 0) * 100);
      const dedupeKey = transaction.square_payment_id || transaction.square_transaction_id || `${transaction.location_id || 'unknown-location'}::${transaction.item_name || 'unknown-item'}::${amountCents}::${effectiveDate}`;
      if (seenTransactionKeys.has(dedupeKey)) return;
      seenTransactionKeys.add(dedupeKey);
      dedupedTransactions.push(transaction);
    });

    const rows = dedupedTransactions.map((transaction) => {
      const config = locationConfigs.find((c) => c?.square_location_id === transaction.location_id);
      const matchedDelivery = findMatchingDeliveryForTransaction(transaction, transaction.store_id || null);
      const store = stores.find((s) => s?.id === transaction.store_id) || (
      matchedDelivery ? stores.find((s) => s?.id === matchedDelivery.store_id) : null) ||
      getStoreForConfig(config) ||
      null;
      const resolvedConfig = config || getConfigForStore(store) || null;
      const resolvedStore = store || getStoreForConfig(config) || null;
      const squareCreatedAt = transaction?.raw_square_data?.created_at || null;
      const collectionDate = squareCreatedAt ? squareCreatedAt.slice(0, 10) : getTransactionEffectiveDateString(transaction);
      const displayDate = collectionDate;
      const collectedByName = matchedDelivery?.driver_name || drivers.find((driver) => driver?.user_id === matchedDelivery?.driver_id)?.user_name || null;
      const _refundPendingTx = !!matchedDelivery?.cod_refund_requested && !String(matchedDelivery?.cod_refunded_at || '');
      const collectionType = _refundPendingTx ? 'Refunding' :
      Array.isArray(matchedDelivery?.cod_payments) && matchedDelivery.cod_payments.length > 0 ?
      Array.from(new Set(matchedDelivery.cod_payments.map((payment) => payment?.type).filter(Boolean))).join(', ') :
      null;

      return {
        id: transaction.id,
        key: `${transaction.id || transaction.square_payment_id || 'transaction'}|${transaction.location_id || '--'}|${collectionDate || displayDate || 'no-date'}|${Number(transaction.amount || 0)}`,
        rawTransaction: transaction,
        amountSet: getTransactionAmountSet(transaction),
        searchNames: getTransactionSearchNames(transaction),
        rawStatus: transaction.status,
        rawStoreId: transaction.store_id || store?.id || null,
        itemName: transaction.item_name || transaction.square_payment_id || 'Square Transaction',
        amount: Number(transaction.amount || 0),
        storeName: resolvedStore?.name || store?.name || resolvedConfig?.name || config?.name || 'Unknown',
        locationId: transaction.location_id || resolvedConfig?.square_location_id || '--',
        catalogId: (() => {
          // Prefer the catalog item's own ID (matches Catalog tab); fall back to transaction's reference
          const linkedCatalogItem = (catalogItems || []).find((ci) =>
          ci.delivery_id && matchedDelivery?.id && ci.delivery_id === matchedDelivery.id ||
          ci.catalog_object_id && transaction.square_catalog_object_id && ci.catalog_object_id === transaction.square_catalog_object_id ||
          ci.id && transaction.square_catalog_object_id && ci.id === transaction.square_catalog_object_id
          );
          return linkedCatalogItem?.catalog_object_id || linkedCatalogItem?.id || transaction.square_catalog_object_id || '--';
        })(),
        transactionId: transaction.square_payment_id || transaction.square_transaction_id || transaction.id || '--',
        deliveryDate: displayDate,
        collectionDate,
        collectionType,
        patientName: matchedDelivery?.patient_name || null,
        subtext: collectedByName ? `Collected by ${collectedByName}` : transaction.payment_method || null,
        driverColor: getDriverColorForId(matchedDelivery?.driver_id || transaction.driver_id),
        notes: transaction.raw_square_data?.note || transaction.raw_square_data?.notes || null,
        actions: matchedDelivery || transaction.square_payment_id || transaction.square_transaction_id ?
        <Button variant="secondary" size="sm" className="border border-emerald-300 bg-emerald-100 text-emerald-800 hover:bg-emerald-100 dark:border-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">Collected</Button> :
        <Button variant="secondary" size="sm" className="border border-amber-300 bg-amber-100 text-amber-800 hover:bg-amber-100 dark:border-amber-700 dark:bg-amber-900/40 dark:text-amber-300">No Match</Button>
      };
    }).sort((a, b) => {
      // Properly formatted names start with MM/DD(STORE)-Name pattern
      const isFormatted = (name) => /^\d{1,2}\/\d{1,2}\([^)]+\)/.test(String(name || ''));
      const aFormatted = isFormatted(a.itemName);
      const bFormatted = isFormatted(b.itemName);
      if (aFormatted && !bFormatted) return -1;
      if (!aFormatted && bFormatted) return 1;
      return String(b.itemName || '').localeCompare(String(a.itemName || ''), undefined, { sensitivity: 'base' });
    });

    const seenRowKeys = new Set();
    return rows.filter((row) => {
      const rowKey = row.key || row.id;
      if (seenRowKeys.has(rowKey)) return false;
      seenRowKeys.add(rowKey);
      return true;
    });
  }, [allTransactions, lookbackStart, visibleLocationIds, selectedStoreFilter, selectedDriverFilter, selectedDriverUserIds, locationConfigs, stores, drivers, getTransactionSearchNames, getTransactionFilterDate, getTransactionEffectiveDateString, findMatchingDeliveryForTransaction, visibleSquareLocationConfigIds, getDriverColorForId]);

  const filteredCatalogRows = useMemo(() => {
    // OWNER RULE (Nov 30 2026): a retried failed COD keeps its amount now, so
    // the same patient+amount must never appear twice: hide the FAILED row's
    // catalog item when a newer same-patient/same-amount retry exists.
    const _newestActiveByPatientAmt = new Map();
    const _failedCandidates = [];
    for (const _d of deliveries || []) {
      const _amt = Math.round(Number(_d?.cod_total_amount_required || 0) * 100);
      if (!(_amt > 0) || !_d?.patient_id) continue;
      const _k = `${_d.patient_id}|${_amt}`;
      const _t = new Date(_d.created_date || 0).getTime();
      const _st = String(_d.status || '');
      if (_st === 'failed') {
        _failedCandidates.push({ id: String(_d.id || ''), k: _k, t: _t });
      } else if (['pending', 'in_transit', 'en_route', 'completed'].includes(_st)) {
        if (_t > (_newestActiveByPatientAmt.get(_k) || 0)) _newestActiveByPatientAmt.set(_k, _t);
      }
    }
    const _dedupedFailedIds = new Set(
      _failedCandidates.filter((f) => (_newestActiveByPatientAmt.get(f.k) || 0) > f.t).map((f) => f.id)
    );
    const rows = (catalogItems || []).
    filter((item) => {
      const linkedDelivery = item.delivery_id ? deliveries.find((d) => d?.id === item.delivery_id) : null;
      // Filter by the store the delivery is assigned to (not the Square Location ID)
      if (selectedStoreFilter && selectedStoreFilter !== 'all') {
        if (!linkedDelivery || linkedDelivery.store_id !== selectedStoreFilter) return false;
      } else if (visibleStoreIds.size > 0 && linkedDelivery?.store_id && !visibleStoreIds.has(linkedDelivery.store_id)) {
        return false;
      }
      if (linkedDelivery?.status === 'pending') return false;
      if (linkedDelivery && _dedupedFailedIds.has(String(linkedDelivery.id))) return false;
      // Exclude if the linked delivery was paid by Debit/Credit (manual override — no Square transaction needed)
      if (linkedDelivery && isManualCardOverride(linkedDelivery)) return false;
      // Archived CODs have no catalog item — the backend deletes it and this guard
      // keeps any pre-sync local mirror rows out of the list until then.
      if (linkedDelivery && isArchivedDelivery(linkedDelivery)) return false;
      // Filter by the driver assigned to the linked delivery (not by Square location)
      if (selectedDriverFilter && selectedDriverFilter !== 'all') {
        if (selectedDriverUserIds.size === 0) return false;
        const deliveryDriverId = linkedDelivery?.driver_id || null;
        if (!deliveryDriverId || !selectedDriverUserIds.has(deliveryDriverId)) return false;
      }
      const itemDate = item.delivery_date || parseSquareItemName(item.name || item.item_name)?.deliveryDate;
      if (itemDate && itemDate > todayDateString) return false;
      return true;
    }).
    map((item) => {
      const config = lookupIndexes.configByLocationId.get(item.location_id);
      const store = lookupIndexes.storeById.get(item.store_id) || getStoreForConfig(config);
      const linkedDelivery = item.delivery_id ? lookupIndexes.deliveryById.get(item.delivery_id) : null;
      const catalogObjectId = item.catalog_object_id || item.id;
      const linkedPatient = linkedDelivery?.patient_id ? lookupIndexes.resolvePatient(linkedDelivery) : null;
      const linkedPatientName = linkedPatient?.full_name || parseSquareItemName(item.name || item.item_name)?.patientName || '';

      // O(1) lookup: try direct match by delivery_id or catalog_object_id first
      let matchingTx = null;
      if (linkedDelivery?.id) matchingTx = lookupIndexes.txByDeliveryId.get(linkedDelivery.id);
      if (matchingTx && !lookupIndexes.isCollectedTx(matchingTx)) matchingTx = null;
      if (!matchingTx && catalogObjectId) matchingTx = lookupIndexes.txByCatalogObjId.get(catalogObjectId) || lookupIndexes.txByCatalogObjId.get(item.id);
      if (matchingTx && !lookupIndexes.isCollectedTx(matchingTx)) matchingTx = null;

      // Fallback: scan only if no direct match
      if (!matchingTx) {
        matchingTx = (allTransactions || []).find((tx) => {
          if (!tx) return false;
          if (!lookupIndexes.isCollectedTx(tx)) return false; // refunded/cancelled/booking rows prove nothing
          if (linkedDelivery?.id && tx.delivery_id === linkedDelivery.id) return true;
          if (tx.square_catalog_object_id && (tx.square_catalog_object_id === catalogObjectId || tx.square_catalog_object_id === item.id)) return true;
          const txAmountCents = Math.round(Number(tx.amount || 0) * 100);
          const itemAmountCents = Math.round(Number(item.price_dollars || item.amount || 0) * 100);
          const amountsMatch = txAmountCents === itemAmountCents;
          const txSearchableText = String(tx.item_name || tx.raw_square_data?.note || tx.raw_square_data?.notes || '').trim();
          const txNameMatches = !!linkedPatientName && !!txSearchableText && patientNamesMatch(linkedPatientName, txSearchableText);
          const catalogItemDateStr = item.delivery_date || parseSquareItemName(item.name || item.item_name)?.deliveryDate;
          const txEffDateForGuard = getTransactionEffectiveDateString(tx);
          const txOnOrAfterItem = !txEffDateForGuard || !catalogItemDateStr || txEffDateForGuard >= catalogItemDateStr;
          // Date-PROXIMITY guard (owner report, Sep 30 2026): a recurring patient
          // (e.g. Therese/Emile Brochu — same $13.72 COD amount on many different
          // dates) has MULTIPLE real completed Square transactions with the exact
          // same name+amount. "On or after" alone matched the Apr 6 catalog item
          // to a Sep 24 transaction — 171 days later, a totally different
          // delivery's payment — showing the Apr 6 item as falsely "Collected".
          // Require the tx to fall within +/-10 days of the item's date (same
          // proximity rule the Deliveries tab and reconcile paths already use).
          const withinProximity = !txEffDateForGuard || !catalogItemDateStr ||
            Math.abs(new Date(`${txEffDateForGuard.slice(0, 10)}T00:00:00`) - new Date(`${catalogItemDateStr.slice(0, 10)}T00:00:00`)) / 86400000 <= 10;
          if (amountsMatch && txNameMatches && txOnOrAfterItem && withinProximity) return true;
          if (!amountsMatch || !item.location_id || tx.location_id !== item.location_id) return false;
          const itemDateStr = item.delivery_date || parseSquareItemName(item.name || item.item_name)?.deliveryDate;
          const txDateStr = getTransactionEffectiveDateString(tx);
          return !!(itemDateStr && txDateStr && itemDateStr === txDateStr);
        }) || null;
      }
      const isCollected = !!matchingTx;
      return {
        id: catalogObjectId,
        key: `${catalogObjectId || 'catalog'}|${item.location_id || '--'}|${item.delivery_date || parseSquareItemName(item.name || item.item_name)?.deliveryDate || 'no-date'}`,
        itemName: item.name || item.item_name || 'Catalog Item',
        amount: Number(item.price_dollars || item.amount || 0),
        storeName: store?.name || config?.name || 'Unknown',
        locationId: item.location_id || '--',
        catalogId: catalogObjectId || '--',
        transactionId: matchingTx ? matchingTx.square_payment_id || matchingTx.square_transaction_id || matchingTx.id || '--' : '--',
        deliveryDate: item.delivery_date || parseSquareItemName(item.name || item.item_name)?.deliveryDate,
        // OWNER SPEC (Nov 9 2026): patient name sits top-right of the store card,
        // so it has to travel on the row instead of living inside a COD description.
        patientName: linkedDelivery?.patient_name || (/^COD for (.+?) \| Delivery/.exec(String(item.description || '')) || [])[1] || null,
        subtext: item.description || item.status || null,
        driverColor: getDriverColorForId(linkedDelivery?.driver_id),
        isCollected,
        actions: isCollected ?
        <Button variant="secondary" size="sm" className="border border-emerald-300 bg-emerald-100 text-emerald-800 hover:bg-emerald-100 dark:border-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">Collected</Button> :
        <div className="flex items-center gap-1">
        <Button
          variant="secondary"
          size="sm"
          onClick={(e) => {
            e.stopPropagation();
            setItemToDelete(item);
          }}
          disabled={deletingId === catalogObjectId || !item.delivery_id}
          className="rounded-lg border border-emerald-300 bg-white text-emerald-700 shadow-sm hover:bg-emerald-50 hover:border-emerald-400 dark:border-emerald-700 dark:bg-slate-900 dark:text-emerald-300 dark:hover:bg-emerald-900/20">
          {deletingId === catalogObjectId ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Collect'}
        </Button>
        {item.delivery_id &&
        <Button
          variant="secondary"
          size="sm"
          onClick={(e) => {
            e.stopPropagation();
            setItemToArchive({ name: item.name || item.item_name, delivery_id: item.delivery_id, catalog_object_id: catalogObjectId, transaction_id: null });
          }}
          disabled={deletingId === catalogObjectId}
          className="rounded-lg border border-blue-300 bg-white text-blue-700 shadow-sm hover:bg-blue-50 hover:border-blue-400 dark:border-blue-700 dark:bg-slate-900 dark:text-blue-300 dark:hover:bg-blue-900/20">
          Archive
        </Button>
        }
        </div>
      };
    }).
    sort((a, b) => {
      const aCollected = a.actions?.props?.className?.includes('bg-emerald-100') || a.actions?.props?.className?.includes('bg-emerald-900') ? 1 : 0;
      const bCollected = b.actions?.props?.className?.includes('bg-emerald-100') || b.actions?.props?.className?.includes('bg-emerald-900') ? 1 : 0;
      if (aCollected !== bCollected) return aCollected - bCollected;
      return String(b.deliveryDate || '').localeCompare(String(a.deliveryDate || ''));
    });

    const seenRowKeys = new Set();
    return rows.filter((row) => {
      const rowKey = row.key || row.id;
      if (seenRowKeys.has(rowKey)) return false;
      seenRowKeys.add(rowKey);
      return true;
    });
  }, [catalogItems, locationConfigs, stores, visibleLocationIds, visibleStoreIds, selectedStoreFilter, deletingId, lookbackStart, todayDateString, deliveries, visibleSquareLocationConfigIds, allTransactions, lookupIndexes, getDriverColorForId, selectedDriverFilter, selectedDriverUserIds]);

  const reconciliationRows = useMemo(() => {
    // Reuses the EXACT same matching logic as filteredDeliveryRows (the Deliveries tab,
    // confirmed to correctly show all uncollected COD deliveries including Susan Gillie's
    // $35 on Jun 22). We then filter down to only Cash/Check payments that haven't been
    // matched to a Square transaction yet — those are the items that still need to be
    // pushed into Square (Debit/Credit are collected via card machine directly and don't
    // need Square catalog items).
    const rows = (deliveries || []).filter((d) => d && Number(d.cod_total_amount_required || 0) > 0).
    filter((delivery) => {
      if (!delivery) return false;
      // RULE: Failed deliveries are exempt from Reconcile and Square Catalog update.
      // The backend (squareGetCodData2) also excludes them from returned data
      // and cleans up orphaned catalog items for failed deliveries.
      if (['failed', 'cancelled', 'pending'].includes(delivery.status)) return false;
      // Already confirmed collected — the purge-on-collection design (squareGetCodData2
      // 5a) deletes this delivery's SquareTransaction + SquareCatalogItems rows once
      // Square confirms the real order match, so matchingTx/linkedCatalog below can
      // NEVER find them again. Without this check every confirmed-collected cash COD
      // reappears here forever as a bogus "New Catalog Item" (missing transaction id).
      if (delivery.cod_confirmed_collected) return false;
      // Archived CODs are written off — never a New Catalog Item candidate.
      if (isArchivedDelivery(delivery)) return false;
      // Exclude future-dated deliveries — not yet assigned/accepted
      if (delivery.delivery_date && delivery.delivery_date > todayDateString) return false;
      // Only show deliveries for stores that have a Square location config
      const deliveryStore = stores.find((s) => s?.id === delivery.store_id);
      const deliveryConfig = getConfigForStore(deliveryStore);
      if (!deliveryConfig?.id || !visibleSquareLocationConfigIds.has(deliveryConfig.id)) return false;
      // Store filter: if a specific store is selected, filter by it
      if (selectedStoreFilter && selectedStoreFilter !== 'all') {
        if (delivery.store_id !== selectedStoreFilter) return false;
      }
      const deliveryDate = delivery.delivery_date ? new Date(`${String(delivery.delivery_date).slice(0, 10)}T00:00:00`) : null;
      if (!(deliveryDate instanceof Date) || Number.isNaN(deliveryDate.getTime()) || deliveryDate < lookbackStart) return false;
      if (selectedDriverFilter !== 'all') {
        if (selectedDriverUserIds.size === 0) return false;
        if (!selectedDriverUserIds.has(delivery.driver_id)) return false;
      }
      // Only Cash payments belong in Reconcile — Debit/Credit/Check are collected
      // directly via card machine (or treated like card) and don't need a matching Square catalog item.
      const codPayments = Array.isArray(delivery?.cod_payments) ? delivery.cod_payments : [];
      const hasCash = codPayments.some((p) => isCashLikeType(p?.type));
      if (!hasCash) return false;
      return true;
    }).
    sort((a, b) => String(b.delivery_date || '').localeCompare(String(a.delivery_date || ''))).
    map((delivery) => {
      const patient = lookupIndexes.resolvePatient(delivery);
      const store = lookupIndexes.storeById.get(delivery.store_id);
      const config = getConfigForStore(store);
      const linkedCatalog = lookupIndexes.catalogByDeliveryId.get(delivery.id);
      const resolvedLocationId = config?.square_location_id || null;

      // O(1) lookup: try direct match by delivery_id first
      let matchingTx = lookupIndexes.txByDeliveryId.get(delivery.id) || null;

      // Fallback: scan transactions only if no direct match (much smaller scope)
      if (!matchingTx) {
        const deliveryAmountSet = getDeliveryPaymentAmountSet(delivery);
        const patientName = patient?.full_name || '';
        const deliveryStoreAbbr = String(store?.abbreviation || '').trim().toLowerCase();
        matchingTx = (allTransactions || []).find((tx) => {
          if (!tx || tx.type !== 'collection') return false;
          if (String(tx?.status || '').toLowerCase() !== 'completed') return false;
          if (!(tx?.square_transaction_id && String(tx.square_transaction_id).trim())) return false; // bookkeeping pending rows are NOT Square transactions
          if (tx.delivery_id && tx.delivery_id === delivery.id) return true;
          // Retained tx history is 6 months deep: an old same-patient/same-amount
          // tx is NOT this delivery's collection. A POS ring happens within days
          // of the delivery — require date proximity for every fuzzy fallback path.
          const txParsed = parseSquareItemName(String(tx.item_name || ''));
          const txDateStr = txParsed?.deliveryDate || String(tx.raw_square_data?.payment_date || tx.raw_square_data?.order_created_at || '').slice(0, 10) || null;
          if (txDateStr && delivery.delivery_date) {
            const dayDiff = Math.abs(new Date(`${txDateStr.slice(0, 10)}T00:00:00`) - new Date(`${String(delivery.delivery_date).slice(0, 10)}T00:00:00`)) / 86400000;
            if (!Number.isFinite(dayDiff) || dayDiff > 10) return false;
          }
          const txSearchText = String(tx.item_name || tx.raw_square_data?.note || tx.raw_square_data?.notes || '').trim();
          const nameMatches = !!(patientName && txSearchText && patientNamesMatch(patientName, txSearchText));
          const txAmountSet = getTransactionAmountSet(tx);
          const amountsMatch = amountSetsIntersect(deliveryAmountSet, txAmountSet);
          if (amountsMatch && nameMatches) return true;
          if (!amountsMatch) return false;
          const parsed = parseSquareItemName(String(tx.item_name || ''));
          const txDate = parsed?.deliveryDate || null;
          const txStoreAbbr = String(parsed?.storeAbbr || '').trim().toLowerCase();
          const abbrMatches = !!deliveryStoreAbbr && (txStoreAbbr === deliveryStoreAbbr || String(tx.item_name || '').toLowerCase().includes(deliveryStoreAbbr));
          if (txDate === delivery.delivery_date && (abbrMatches || nameMatches || tx.location_id === resolvedLocationId)) return true;
          if (abbrMatches && nameMatches) return true;
          return false;
        }) || null;
      }

      // Already matched to a Square transaction — this is "Collected", not a Reconcile candidate
      if (matchingTx) return null;

      // Already has a Square catalog item — already reconciled, don't show again
      if (linkedCatalog) return null;

      const patientName = patient?.full_name || '';
      // OWNER RULE (Dec 18 2026): a refund that is only REQUESTED reads
      // 'Refunding' (orange on the badge) — the money is still swiped on the
      // card until the COD is marked Refunded on the Balances page.
      const _refundPending = !!delivery?.cod_refund_requested && !String(delivery?.cod_refunded_at || '');
      const collectionType = _refundPending ? 'Refunding' :
      Array.isArray(delivery?.cod_payments) && delivery.cod_payments.length > 0 ?
      Array.from(new Set(delivery.cod_payments.map((payment) => payment?.type).filter(Boolean))).join(', ') :
      null;

      const computedItemName = formatItemNameForDisplay(delivery?.delivery_date, store?.abbreviation, patientName);

      return {
        id: delivery.id,
        key: `${delivery.id || 'delivery'}|${resolvedLocationId || '--'}|${delivery.delivery_date || 'no-date'}`,
        rawDelivery: delivery,
        amountSet: getDeliveryPaymentAmountSet(delivery),
        rawStoreId: delivery.store_id || null,
        itemName: computedItemName,
        amount: Number(delivery.cod_total_amount_required || 0),
        storeName: store?.name || 'Unknown',
        locationId: resolvedLocationId || '--',
        catalogId: linkedCatalog?.catalog_object_id || '--',
        transactionId: '--',
        deliveryDate: delivery.delivery_date,
        collectionType,
        subtext: delivery.driver_name || null,
        driverColor: getDriverColorForId(delivery.driver_id),
        crossStoreAlert: null,
        actions:
        <div className="flex items-center gap-1">
        <Button
          variant="secondary"
          size="sm"
          onClick={(e) => {
            e.stopPropagation();
            setItemToDelete({
              name: computedItemName,
              catalog_object_id: null,
              delivery_id: delivery.id,
              transaction_id: null
            });
          }}
          disabled={deletingId === delivery.id}
          className="rounded-lg border border-emerald-300 bg-white text-emerald-700 shadow-sm hover:bg-emerald-50 hover:border-emerald-400 dark:border-emerald-700 dark:bg-slate-900 dark:text-emerald-300 dark:hover:bg-emerald-900/20">
          {deletingId === delivery.id ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Collect'}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={(e) => {
            e.stopPropagation();
            setItemToArchive({ name: computedItemName, catalog_object_id: null, delivery_id: delivery.id, transaction_id: null });
          }}
          disabled={deletingId === delivery.id}
          className="rounded-lg border border-blue-300 bg-white text-blue-700 shadow-sm hover:bg-blue-50 hover:border-blue-400 dark:border-blue-700 dark:bg-slate-900 dark:text-blue-300 dark:hover:bg-blue-900/20">
          Archive
        </Button>
        </div>

      };
    }).
    filter(Boolean);

    const seenRowKeys = new Set();
    return rows.filter((row) => {
      const rowKey = row.key || row.id;
      if (seenRowKeys.has(rowKey)) return false;
      seenRowKeys.add(rowKey);
      return true;
    });
  }, [deliveries, stores, visibleSquareLocationConfigIds, selectedStoreFilter, lookbackStart, todayDateString, selectedDriverFilter, selectedDriverUserIds, locationConfigs, allTransactions, lookupIndexes, formatItemNameForDisplay, getDriverColorForId]);

  reconciliationRowsRef.current = reconciliationRows;
  filteredCatalogRowsRef.current = filteredCatalogRows;

  const codDeliveriesCount = useMemo(() => filteredDeliveryRows.length, [filteredDeliveryRows]);

  const collectedCodTypeBreakdown = useMemo(() => {
    const counts = { Cash: 0, Debit: 0, Credit: 0, Cheque: 0, Other: 0 };
    filteredDeliveryRows.forEach((row) => {
      const delivery = row.rawDelivery;
      if (!delivery) return;
      const codPayments = Array.isArray(delivery.cod_payments) ? delivery.cod_payments : [];
      if (codPayments.length > 0) {
        const deliveryTypes = new Set(codPayments.filter((payment) => Number(payment?.amount || 0) > 0).map((payment) => payment?.type).filter((type) => ['Cash', 'Debit', 'Credit', 'Cheque', 'Other'].includes(type)));
        deliveryTypes.forEach((type) => {counts[type === 'Check' ? 'Cheque' : type] += 1;});
      }
    });
    return counts;
  }, [filteredDeliveryRows]);

  const filteredCardSalesCount = useMemo(() => filteredTransactionRows.length, [filteredTransactionRows]);
  const filteredSalesCount = useMemo(() => soldCatalogItems.filter((transaction) => isCardSaleTransaction(transaction)).length, [soldCatalogItems, isCardSaleTransaction]);

  const viewCounts = {
    deliveries: filteredDeliveryRows.length,
    transactions: filteredTransactionRows.length,
    catalog: filteredCatalogRows.length,
    reconciliation: reconciliationRows.length
  };

  const activeViewStats = useMemo(() => {
    if (activeView === 'deliveries') {
      return {
        primaryLabel: 'COD Deliveries',
        primaryValue: filteredDeliveryRows.length,
        amountLabel: 'Total COD',
        amountValue: filteredDeliveryRows.reduce((sum, row) => sum + Number(row.amount || 0), 0),
        locationLabel: 'City Stores',
        locationValue: visibleStoreIds.size
      };
    }
    if (activeView === 'transactions') {
      return {
        primaryLabel: 'Transactions',
        primaryValue: filteredTransactionRows.length,
        amountLabel: 'Collected Amount',
        amountValue: filteredTransactionRows.reduce((sum, row) => sum + Number(row.amount || 0), 0),
        locationLabel: 'Square Locations',
        locationValue: new Set(filteredTransactionRows.map((row) => row.locationId).filter(Boolean)).size
      };
    }
    if (activeView === 'reconciliation') {
      return {
        primaryLabel: 'Unmatched Deliveries',
        primaryValue: reconciliationRows.length,
        amountLabel: 'Unmatched Amount',
        amountValue: reconciliationRows.reduce((sum, row) => sum + Number(row.amount || 0), 0),
        locationLabel: 'Square Locations',
        locationValue: new Set(reconciliationRows.map((row) => row.locationId).filter(Boolean)).size
      };
    }
    return {
      primaryLabel: 'Catalog Items',
      primaryValue: filteredCatalogRows.length,
      amountLabel: 'Total Amount',
      amountValue: filteredCatalogRows.reduce((sum, row) => sum + Number(row.amount || 0), 0),
      locationLabel: 'Square Locations',
      locationValue: new Set(filteredCatalogRows.map((row) => row.locationId).filter(Boolean)).size
    };
  }, [activeView, filteredCatalogRows, filteredDeliveryRows, filteredTransactionRows, reconciliationRows, visibleStoreIds]);

  const isDriverView = !!(currentUser && !isAppOwner(currentUser) && userHasRole(currentUser, 'driver'));

  return (
    <div className="px-4 md:px-6 pt-4 md:pt-6 bg-background text-foreground w-full h-full overflow-y-auto md:overflow-hidden flex flex-col">
      {/* ═══════════════════════════════════════════════════════════════════
                                   MASTER LAYOUT  –  2 main rows × 2 columns
                                   Left column  : auto/shrink  (content-width)
                                   Right column : flex-1       (fills remaining width)
                               ═══════════════════════════════════════════════════════════════════ */}
      <div className="flex-shrink-0 mb-4 space-y-3">

        {/* ── Row 1: Filters (2×2 grid on mobile, single row on desktop) + Tab buttons ── */}
        <div className="grid grid-cols-2 gap-2 md:flex md:flex-row md:flex-wrap md:items-center md:gap-2">
          {currentUser && isAppOwner(currentUser) && drivers.length > 0 &&
          <Select value={selectedDriverFilter} onValueChange={setSelectedDriverFilter}>
            <SelectTrigger className="w-full md:w-40 text-sm shrink-0">
              <SelectValue placeholder="All Drivers" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Drivers</SelectItem>
              {drivers.map((driver) =>
              <SelectItem key={driver.id} value={driver.id}>{driver.user_name}</SelectItem>
              )}
            </SelectContent>
          </Select>
          }
          {isDriverView && currentAppUser &&
          <Select value={selectedDriverFilter} disabled>
            <SelectTrigger className="w-full md:w-40 text-sm opacity-70 cursor-not-allowed shrink-0">
              <SelectValue>{currentAppUser.user_name}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={currentAppUser.id}>{currentAppUser.user_name}</SelectItem>
            </SelectContent>
          </Select>
          }
          <Select value={selectedStoreFilter} onValueChange={setSelectedStoreFilter}>
            <SelectTrigger className="w-full md:w-40 text-sm shrink-0">
              <SelectValue placeholder="All Stores" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Stores</SelectItem>
              {availableStoresForFilter.map((store) =>
              <SelectItem key={store.id} value={store.id}>{store.name}</SelectItem>
              )}
            </SelectContent>
          </Select>
          <Select value={selectedDaysRange} onValueChange={setSelectedDaysRange}>
            <SelectTrigger className="w-full md:w-28 text-sm shrink-0">
              <SelectValue placeholder="Days" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="7">7 Days</SelectItem>
              <SelectItem value="14">14 Days</SelectItem>
              <SelectItem value="21">21 Days</SelectItem>
              <SelectItem value="28">28 Days</SelectItem>
              <SelectItem value="45">45 Days</SelectItem>
              <SelectItem value="60">60 Days</SelectItem>
              <SelectItem value="90">90 Days</SelectItem>
              <SelectItem value="180">180 Days</SelectItem>
            </SelectContent>
          </Select>
          {currentUser && !isDriverView &&
          <Button onClick={() => syncFromSquare({ force: true })} disabled={isLoading || isSyncing} className="w-full md:w-auto gap-1 rounded-lg border border-slate-300 bg-white text-sm text-slate-900 shadow-sm hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800 px-3 shrink-0">
            <CloudDownload className={`w-4 h-4 flex-shrink-0 ${isSyncing ? 'animate-pulse' : ''}`} />
            {isSyncing ? (backfillProgress ? 'Backfilling...' : 'Syncing...') : 'Sync'}
          </Button>
          }
          {currentUser && isAppOwner(currentUser) &&
          <Button onClick={runSixMonthBackfill} disabled={isLoading || isSyncing} className="w-full md:w-auto gap-1 rounded-lg border border-slate-300 bg-white text-sm text-slate-900 shadow-sm hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800 px-3 shrink-0" title="One-time: pull 6 months of Square transactions and keep history back to the oldest uncollected COD">
            <CloudDownload className={`w-4 h-4 flex-shrink-0 ${backfillProgress ? 'animate-pulse' : ''}`} />
            {backfillProgress ? 'Backfilling…' : '6-Month Backfill'}
          </Button>
          }
          {currentUser && isAppOwner(currentUser) &&
          <div className="col-span-2 md:col-span-auto flex flex-row items-center gap-2 md:ml-auto shrink-0">
            {[{ key: 'deliveries', label: 'Deliveries' }, { key: 'transactions', label: 'Transactions' }, { key: 'catalog', label: 'Catalog' }, { key: 'reconciliation', label: 'Reconcile' }].map((view) =>
            <Button
              key={view.key}
              type="button"
              variant={activeView === view.key ? 'default' : 'outline'}
              size="sm"
              onClick={() => setActiveView(view.key)}
              className="w-24 md:w-28 h-auto py-1.5 justify-center rounded-md px-2 flex-col gap-0 shrink-0">
              <span className="text-xs font-medium leading-tight">{view.label}</span>
              {typeof viewCounts[view.key] === 'number' && <span className="text-[11px] opacity-60 leading-tight">{viewCounts[view.key]}</span>}
            </Button>
            )}
          </div>
          }
          {!isDriverView && currentUser && !isAppOwner(currentUser) &&
          <div className="col-span-2 md:col-span-auto md:ml-auto">
            <SquareCodViewSwitcher activeView={activeView} onChange={setActiveView} counts={viewCounts} />
          </div>
          }
        </div>

        {/* ── Catalog: 4 stat cards (full width) ── */}
        {activeView === 'catalog' && currentUser && (() => {
          const catalogDeliveryIdsForStats = new Set(filteredCatalogRows.map((r) => r.rawDelivery?.id || r.id).filter(Boolean));
          const newCatalogItems = reconciliationRows.filter((r) => {
            if (r.catalogId && r.catalogId !== '--') return false;
            const deliveryId = r.rawDelivery?.id || r.id;
            return !catalogDeliveryIdsForStats.has(deliveryId);
          });
          const newCatalogTotal = newCatalogItems.reduce((s, r) => s + Number(r.amount || 0), 0);
          const uncollectedRows = filteredCatalogRows.filter((row) => !row.isCollected);
          const collectedRows = filteredCatalogRows.filter((row) => row.isCollected);
          const uncollectedTotal = uncollectedRows.reduce((sum, row) => sum + Number(row.amount || 0), 0);
          const collectedAmount = collectedRows.reduce((sum, row) => sum + Number(row.amount || 0), 0);
          const catalogTotal = filteredCatalogRows.reduce((sum, row) => sum + Number(row.amount || 0), 0);
          const grandTotal = catalogTotal + newCatalogTotal - collectedAmount;
          const totalItemCount = filteredCatalogRows.length + newCatalogItems.length;
          const catalogOnlyItemCount = filteredCatalogRows.length;
          const overallPool = catalogTotal + newCatalogTotal > 0 ? catalogTotal + newCatalogTotal : 1;
          const collectedPct = (collectedAmount / overallPool) * 100;
          const catalogPct = (catalogTotal / overallPool) * 100;
          const newItemsPct = (newCatalogTotal / overallPool) * 100;
          return (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="bg-white dark:bg-slate-900 rounded-xl shadow-sm border border-slate-100 dark:border-slate-800 overflow-hidden">
                <div className="px-4 md:px-5 pt-4 pb-3">
                  <div className="text-[11px] font-semibold tracking-widest uppercase text-slate-400 dark:text-slate-400 mb-2">Total Amount</div>
                  <div className="flex items-end justify-between gap-2">
                    <div className="text-xl font-bold text-slate-900 dark:text-slate-50 tabular-nums">${grandTotal.toFixed(2)}</div>
                    <div className="text-xs text-slate-400 dark:text-slate-400 pb-0.5 whitespace-nowrap">{totalItemCount} item{totalItemCount !== 1 ? 's' : ''}</div>
                  </div>
                  <div className="mt-2 h-1.5 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden flex">
                    {collectedPct > 0 && <div className="h-full bg-emerald-500" style={{ width: `${collectedPct}%` }} />}
                    {catalogPct > 0 && <div className="h-full bg-blue-500" style={{ width: `${catalogPct}%` }} />}
                    {newItemsPct > 0 && <div className="h-full bg-amber-400" style={{ width: `${newItemsPct}%` }} />}
                  </div>
                </div>
              </div>
              <div className="bg-white dark:bg-slate-900 rounded-xl shadow-sm border border-slate-100 dark:border-slate-800 overflow-hidden">
                <div className="px-4 md:px-5 pt-4 pb-3">
                  <div className="text-[11px] font-semibold tracking-widest uppercase text-slate-400 dark:text-slate-400 mb-2">Total Collected</div>
                  <div className="flex items-end justify-between gap-2">
                    <div className="text-xl font-bold text-slate-900 dark:text-slate-50 tabular-nums">${collectedAmount.toFixed(2)}</div>
                    <div className="text-xs text-slate-400 dark:text-slate-400 pb-0.5 whitespace-nowrap">{collectedRows.length} item{collectedRows.length !== 1 ? 's' : ''}</div>
                  </div>
                  <div className="mt-2 h-1.5 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                    <div className="h-full bg-emerald-500" style={{ width: `${collectedPct}%` }} />
                  </div>
                </div>
              </div>
              <div className="bg-white dark:bg-slate-900 rounded-xl shadow-sm border border-slate-100 dark:border-slate-800 overflow-hidden">
                <div className="px-4 md:px-5 pt-4 pb-3">
                  <div className="text-[11px] font-semibold tracking-widest uppercase text-slate-400 dark:text-slate-400 mb-2">Catalog Items</div>
                  <div className="flex items-end justify-between gap-2">
                    <div className="text-xl font-bold text-slate-900 dark:text-slate-50 tabular-nums">${catalogTotal.toFixed(2)}</div>
                    <div className="text-xs text-slate-400 dark:text-slate-400 pb-0.5 whitespace-nowrap">{catalogOnlyItemCount} item{catalogOnlyItemCount !== 1 ? 's' : ''}</div>
                  </div>
                  <div className="mt-2 h-1.5 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                    <div className="h-full bg-blue-500" style={{ width: `${catalogPct}%` }} />
                  </div>
                </div>
              </div>
              <div className="bg-white dark:bg-slate-900 rounded-xl shadow-sm border border-slate-100 dark:border-slate-800 overflow-hidden">
                <div className="px-4 md:px-5 pt-4 pb-3">
                  <div className="text-[11px] font-semibold tracking-widest uppercase text-slate-400 dark:text-slate-400 mb-2">New Items</div>
                  <div className="flex items-end justify-between gap-2">
                    <div className="text-xl font-bold text-slate-900 dark:text-slate-50 tabular-nums">${newCatalogTotal.toFixed(2)}</div>
                    <div className="text-xs text-slate-400 dark:text-slate-400 pb-0.5 whitespace-nowrap">{newCatalogItems.length} item{newCatalogItems.length !== 1 ? 's' : ''}</div>
                  </div>
                  <div className="mt-2 h-1.5 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                    <div className="h-full bg-amber-400" style={{ width: `${newItemsPct}%` }} />
                  </div>
                </div>
              </div>
            </div>
          );
        })()}

        {/* ── Catalog: By Store cards (full width, stretched) ── */}
        {activeView === 'catalog' && currentUser && locationConfigs.length > 0 &&
        <div className="w-full">
          <h2 className="text-sm font-semibold mb-1.5 text-slate-900 dark:text-slate-50">By Store</h2>
          <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
            {(() => {
              const storeCardMap = new Map();
              const catalogDeliveryIdsForStoreCards = new Set(filteredCatalogRows.map((r) => r.rawDelivery?.id || r.id).filter(Boolean));
              const newCatalogItemsForStore = reconciliationRows.filter((r) => {
                if (r.catalogId && r.catalogId !== '--') return false;
                const deliveryId = r.rawDelivery?.id || r.id;
                return !catalogDeliveryIdsForStoreCards.has(deliveryId);
              });
              for (const item of filteredCatalogRows) {
                const parsed = parseSquareItemName(item.itemName || item.name || '');
                const abbr = parsed?.storeAbbr ? parsed.storeAbbr.toUpperCase() : null;
                const locationId = item.locationId;
                const config = locationConfigs.find((c) => c?.square_location_id === locationId);
                const storeByAbbr = abbr ? stores.find((s) => s?.abbreviation?.toUpperCase() === abbr) : null;
                const storeByConfig = getStoreForConfig(config);
                const resolvedStore = storeByAbbr || storeByConfig;
                const label = resolvedStore?.name || abbr || config?.name || 'Unknown';
                const sortOrder = resolvedStore?.sort_order ?? Infinity;
                const cardKey = `${locationId}::${abbr || 'unknown'}`;
                if (!storeCardMap.has(cardKey)) storeCardMap.set(cardKey, { label, locationId, config, storeAbbr: abbr, sortOrder, items: [], newItems: [] });
                storeCardMap.get(cardKey).items.push(item);
              }
              for (const row of newCatalogItemsForStore) {
                const store = stores.find((s) => s?.id === row.rawStoreId);
                const config = store ? getConfigForStore(store) : null;
                const locationId = row.locationId !== '--' ? row.locationId : config?.square_location_id || null;
                if (!locationId) continue;
                const abbr = store?.abbreviation?.toUpperCase() || null;
                const label = store?.name || row.storeName || 'Unknown';
                const sortOrder = store?.sort_order ?? Infinity;
                const cardKey = `${locationId}::${abbr || 'unknown'}`;
                if (!storeCardMap.has(cardKey)) storeCardMap.set(cardKey, { label, locationId, config, storeAbbr: abbr, sortOrder, items: [], newItems: [] });
                storeCardMap.get(cardKey).newItems.push(row);
              }
              return Array.from(storeCardMap.values()).sort((a, b) => a.sortOrder - b.sortOrder).map(({ label, locationId, config, storeAbbr, items, newItems }) => {
                const codTotal = items.reduce((sum, item) => sum + Number(item.amount || 0), 0) + (newItems || []).reduce((sum, r) => sum + Number(r.amount || 0), 0);
                const itemCount = items.length + (newItems || []).length;
                const resolvedStore = storeAbbr ? stores.find((s) => s?.abbreviation?.toUpperCase() === storeAbbr) : getStoreForConfig(config);
                const defaultDriverId = resolvedStore?.weekday_am_driver_id || resolvedStore?.weekday_pm_driver_id || resolvedStore?.saturday_am_driver_id || null;
                const defaultDriver = defaultDriverId ? drivers.find((d) => d?.id === defaultDriverId || d?.user_id === defaultDriverId) : null;
                const driverHex = defaultDriver?.user_name ? generateDriverColor(defaultDriver.user_name) : null;
                const cardStoreColor = driverHex ? { border: driverHex, bg: hexToRgba(driverHex, 0.06) } : undefined;
                return (
                  <LocationSummaryCard
                    key={`${locationId}::${storeAbbr || 'unknown'}`}
                    location={{ name: label, square_location_id: locationId }}
                    codTotal={codTotal}
                    itemCount={itemCount}
                    storeColor={cardStoreColor}
                    onClick={() => config && setSelectedLocation(config)} />
                );
              });
            })()}
          </div>
        </div>
        }

        {/* ── Reconciliation: 10 stat cards — full width, centered two-line ── */}
        {activeView === 'reconciliation' && currentUser && isAppOwner(currentUser) &&
        <div className="grid grid-cols-2 sm:grid-cols-5 md:grid-cols-10 gap-2">
          <Card className="bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700">
            <CardContent className="p-3 flex flex-col items-center justify-center text-center gap-0.5 h-full">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Locations</div>
              <div className="text-base font-bold text-blue-600 dark:text-blue-400 tabular-nums">{new Set(reconciliationRows.map((r) => r.locationId).filter(Boolean)).size}</div>
            </CardContent>
          </Card>
          <Card className="bg-white dark:bg-slate-900 border-emerald-200 dark:border-emerald-800">
            <CardContent className="p-3 flex flex-col items-center justify-center text-center gap-0.5 h-full">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Transactions</div>
              <div className="text-base font-bold text-emerald-600 dark:text-emerald-400 tabular-nums">{filteredTransactionRows.length}</div>
            </CardContent>
          </Card>
          <Card className="bg-white dark:bg-slate-900 border-emerald-200 dark:border-emerald-800">
            <CardContent className="p-3 flex flex-col items-center justify-center text-center gap-0.5 h-full">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Collected $</div>
              <div className="text-base font-bold text-emerald-600 dark:text-emerald-400 tabular-nums">${filteredTransactionRows.reduce((s, r) => s + Number(r.amount || 0), 0).toFixed(2)}</div>
            </CardContent>
          </Card>
          <Card className="bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700">
            <CardContent className="p-3 flex flex-col items-center justify-center text-center gap-0.5 h-full">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Cash</div>
              <div className="text-base font-bold text-slate-900 dark:text-slate-50 tabular-nums">{collectedCodTypeBreakdown.Cash}</div>
            </CardContent>
          </Card>
          <Card className="bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700">
            <CardContent className="p-3 flex flex-col items-center justify-center text-center gap-0.5 h-full">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Debit</div>
              <div className="text-base font-bold text-slate-900 dark:text-slate-50 tabular-nums">{collectedCodTypeBreakdown.Debit}</div>
            </CardContent>
          </Card>
          <Card className="bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700">
            <CardContent className="p-3 flex flex-col items-center justify-center text-center gap-0.5 h-full">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Credit</div>
              <div className="text-base font-bold text-slate-900 dark:text-slate-50 tabular-nums">{collectedCodTypeBreakdown.Credit}</div>
            </CardContent>
          </Card>
          <Card className="bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700">
            <CardContent className="p-3 flex flex-col items-center justify-center text-center gap-0.5 h-full">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">COD Deliveries</div>
              <div className="text-base font-bold text-slate-900 dark:text-slate-50 tabular-nums">{codDeliveriesCount}</div>
            </CardContent>
          </Card>
          <Card className="bg-white dark:bg-slate-900 border-red-200 dark:border-red-800">
            <CardContent className="p-3 flex flex-col items-center justify-center text-center gap-0.5 h-full">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Unmatched</div>
              <div className="text-base font-bold text-red-600 dark:text-red-400 tabular-nums">{reconciliationRows.length}</div>
            </CardContent>
          </Card>
          <Card className="bg-white dark:bg-slate-900 border-red-200 dark:border-red-800">
            <CardContent className="p-3 flex flex-col items-center justify-center text-center gap-0.5 h-full">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Unmatched $</div>
              <div className="text-base font-bold text-red-600 dark:text-red-400 tabular-nums">${reconciliationRows.reduce((s, r) => s + Number(r.amount || 0), 0).toFixed(2)}</div>
            </CardContent>
          </Card>
          <Card className="bg-white dark:bg-slate-900 border-orange-200 dark:border-orange-800">
            <CardContent className="p-3 flex flex-col items-center justify-center text-center gap-0.5 h-full">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Cross-Store</div>
              <div className="text-base font-bold text-orange-600 dark:text-orange-400 tabular-nums">{reconciliationRows.filter((r) => r.crossStoreAlert).length}</div>
            </CardContent>
          </Card>
        </div>
        }

        {bgSyncProgress.stage !== 'idle' &&
        <div className="mt-3">
          <BackgroundSyncProgressBar progress={bgSyncProgress} />
        </div>
        }
        {lastCleanup &&
        <div className="mt-3">
          <Card className="bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700">
            <CardContent className="p-3">
              <div className="flex flex-wrap items-center gap-3 text-sm">
                <CheckCircle className="w-4 h-4 text-emerald-600" />
                <span className="font-semibold">Last Cleanup</span>
                <span className="text-slate-600 dark:text-slate-400">Processed: {lastCleanup.processed}</span>
                <span className="text-slate-600 dark:text-slate-400">Deleted OK: {lastCleanup.counts['delete']?.ok || 0}</span>
                <span className="text-slate-600 dark:text-slate-400">Upserted OK: {lastCleanup.counts['upsert']?.ok || 0}</span>
                <span className="ml-auto text-xs flex items-center gap-1 text-slate-500 dark:text-slate-400">
                  <Clock className="w-3 h-3" />
                  {new Date(lastCleanup.finishedAt || lastCleanup.startedAt).toLocaleString()}
                </span>
              </div>
            </CardContent>
          </Card>
        </div>
        }
      </div>

      <div className="md:flex-1 md:min-h-0 flex flex-col">
        {error &&
        <div className="p-3 md:p-4 rounded-lg mb-6 text-sm md:text-base bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-400 border border-red-200 dark:border-red-800">
            Error: {error}
          </div>
        }

        {activeView === 'reconciliation' ?
        <SquareCodDatasetTable
          key="reconciliation"
          title="Reconciliation"
          rows={reconciliationRows}
          isLoading={isLoading}
          emptyTitle="No unmatched deliveries"
          emptyDescription="Deliveries that do not have a matching transaction by amount and Square location will appear here."
          showLocationColumn={currentUser && isAppOwner(currentUser)}
          navHeight={navHeight}
          headerStatus={syncStatus ? <SyncStatusInline syncStatus={syncStatus} isSyncing={isSyncing} error={error} collectedCodTypeBreakdown={collectedCodTypeBreakdown} /> : undefined}
          headerActions={!isDriverView && currentUser && isAppOwner(currentUser) ?
          <>
              <Button
              onClick={updateCatalog}
              disabled={isLoading || isUpdatingCatalog || isSyncing || reconciliationRows.length === 0}
              className="h-9 gap-1.5 rounded-md border border-slate-300 bg-white text-sm text-slate-900 shadow-sm hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800 px-2 disabled:opacity-50 disabled:cursor-not-allowed">
                <CloudDownload className={`w-4 h-4 flex-shrink-0 ${isUpdatingCatalog ? 'animate-spin' : ''}`} />
                <span>{isUpdatingCatalog ? 'Updating...' : 'Update Catalog'}</span>
              </Button>
            </> :
          undefined} /> :

        activeView === 'deliveries' ?
        <SquareCodDatasetTable key="deliveries" title="In App COD Deliveries" rows={filteredDeliveryRows} isLoading={isLoading} emptyTitle="No COD deliveries found" emptyDescription="COD deliveries from your local cache will appear here even if Square data was cleared." showLocationColumn={currentUser && isAppOwner(currentUser)} navHeight={navHeight} headerStatus={syncStatus ? <SyncStatusInline syncStatus={syncStatus} isSyncing={isSyncing} error={error} collectedCodTypeBreakdown={collectedCodTypeBreakdown} /> : undefined} groupByCollected showCatalogColumn archivedRows={archivedDeliveryRows} onTenderChange={handleDatasetTenderChange} /> :
        activeView === 'transactions' ?
        <SquareCodDatasetTable key="transactions" title="Square Transactions" rows={filteredTransactionRows} isLoading={isLoading} emptyTitle="No Square transactions found" emptyDescription="Recent Square transactions for the active city will appear here." showLocationColumn={currentUser && isAppOwner(currentUser)} navHeight={navHeight} headerStatus={syncStatus ? <SyncStatusInline syncStatus={syncStatus} isSyncing={isSyncing} error={error} collectedCodTypeBreakdown={collectedCodTypeBreakdown} /> : undefined} groupByCollected /> :

        <SquareCodDatasetTable
          key="catalog"
          title="Square Catalog Items"
          rows={filteredCatalogRows}
          archivedRows={archivedDeliveryRows}
          isLoading={isLoading}
          emptyTitle="No Square catalog items found"
          emptyDescription={`Offline catalog loaded: ${catalogItems.length} items, visible after filters: ${filteredCatalogItems.length}. If this stays at 0, the current store/driver filters do not match the filtered catalog records.`}
          showLocationColumn={currentUser && isAppOwner(currentUser)}
          navHeight={navHeight}
          showCatalogColumn
          groupByCollected
          newCatalogRows={(() => {
            // Exclude reconciliation rows whose delivery already has a catalog item in filteredCatalogRows
            const catalogDeliveryIds = new Set(filteredCatalogRows.map((r) => r.rawDelivery?.id || r.id).filter(Boolean));
            return reconciliationRows.filter((r) => {
              if (r.catalogId && r.catalogId !== '--') return false; // already has a catalog ID
              const deliveryId = r.rawDelivery?.id || r.id;
              return !catalogDeliveryIds.has(deliveryId); // exclude if already in catalog tab
            });
          })()}
          headerStatus={syncStatus ? <SyncStatusInline syncStatus={syncStatus} isSyncing={isSyncing} error={error} collectedCodTypeBreakdown={collectedCodTypeBreakdown} /> : undefined}
          headerActions={(!isDriverView && currentUser) ? (
          <Button
            onClick={updateCatalog}
            disabled={isLoading || isUpdatingCatalog || isSyncing}
            className="h-9 gap-1.5 rounded-md border border-slate-300 bg-white text-sm text-slate-900 shadow-sm hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800 px-2 disabled:opacity-50 disabled:cursor-not-allowed">
              <CloudDownload className={`w-4 h-4 flex-shrink-0 ${isUpdatingCatalog ? 'animate-spin' : ''}`} />
              <span>{isUpdatingCatalog ? 'Updating...' : 'Update Catalog'}</span>
            </Button>
          ) : undefined} />

        }

        {selectedLocation &&
        <TransactionHistoryPanel location={selectedLocation} transactions={allTransactions} drivers={drivers} catalogItems={catalogItems} onClose={() => setSelectedLocation(null)} />
        }

        {selectedCODItem &&
        <CODItemDetailModal item={selectedCODItem} locationConfigs={locationConfigs} stores={stores} transactions={allTransactions} drivers={drivers} deliveries={deliveries} onClose={() => setSelectedCODItem(null)} />
        }

        <AlertDialog open={!!itemToDelete} onOpenChange={(open) => { if (!open) { setItemToDelete(null); setCollectNote(''); } }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Mark as Collected</AlertDialogTitle>
              <AlertDialogDescription>
                {itemToDelete?.catalog_object_id ?
                <>This will remove "{itemToDelete?.name}" from Square and mark the linked delivery as collected.</> :

                <>This will mark the linked delivery as Debit collected.</>
                }
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="space-y-2 py-2">
              <label className="text-sm font-medium text-foreground">
                Explanation note <span className="text-destructive">*</span>
              </label>
              <Textarea
                value={collectNote}
                onChange={(e) => setCollectNote(e.target.value)}
                placeholder="Why is this being marked as collected? (e.g. 'Cash collected directly from patient, given to driver')"
                className="min-h-[90px]"
                autoFocus />

              <p className="text-xs text-muted-foreground">This note will be added to the delivery's Driver Notes.</p>
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel onClick={() => setCollectNote('')}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={confirmDelete}
                disabled={!collectNote.trim() || deletingId === (itemToDelete?.catalog_object_id || itemToDelete?.delivery_id)}
                className="rounded-lg border border-emerald-700 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50">
                {deletingId === (itemToDelete?.catalog_object_id || itemToDelete?.delivery_id) ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Collected'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <AlertDialog open={!!itemToArchive} onOpenChange={(open) => { if (!open) setItemToArchive(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Archive COD</AlertDialogTitle>
              <AlertDialogDescription>
                This will set "{itemToArchive?.name || 'this COD'}" to the Archived collection type:
                removed from the Square catalog, excluded from all totals, and moved to the ARCHIVED
                section at the bottom of the list. The note "This Deliveries COD has been Archived."
                will be added to the delivery's Driver Notes.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel onClick={() => setItemToArchive(null)}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={confirmArchive}
                disabled={deletingId === (itemToArchive?.catalog_object_id || itemToArchive?.delivery_id)}
                className="rounded-lg border border-blue-700 bg-blue-600 hover:bg-blue-700 disabled:opacity-50">
                {deletingId === (itemToArchive?.catalog_object_id || itemToArchive?.delivery_id) ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Archive'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <AlertDialog open={!!itemToUnarchive} onOpenChange={(open) => { if (!open) setItemToUnarchive(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Unarchive COD</AlertDialogTitle>
              <AlertDialogDescription>
                This will return "{itemToUnarchive?.name || 'this COD'}" to Cash status: the Archived
                payment is removed, the Square catalog item is recreated, and the COD shows up in the
                NOT COLLECTED section again — even if it is older than the 90-day window. The note
                "This Deliveries COD has been Unarchived and returned to Cash status." will be added
                to the delivery's Driver Notes.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel onClick={() => setItemToUnarchive(null)}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={confirmUnarchive}
                disabled={deletingId === itemToUnarchive?.delivery_id}
                className="rounded-lg border border-slate-700 bg-slate-600 hover:bg-slate-700 disabled:opacity-50">
                {deletingId === itemToUnarchive?.delivery_id ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Unarchive'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </div>);

}