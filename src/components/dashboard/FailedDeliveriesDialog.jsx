import React, { useEffect, useMemo, useRef, useState } from "react";
import { base44 } from "@/api/base44Client";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { AlertTriangle, RotateCcw, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { buildRetryDelivery, retriedStampText, returnedStampText } from "@/components/common/stopCardActionHelpers";
import { createDeliveryLocal, updateDeliveryLocal } from "@/components/utils/offlineMutations";
import { syncDeliverySquareCod } from "@/components/utils/squareCodSync";
import { handleCreateReturn } from "@/components/dashboard/handleCreateReturn";
import { performRouteOptimization } from "@/components/utils/routeOptimizationCoordinator";
import { readDriverLocation } from "@/components/utils/nextFlagReset";
import { resolveActionDateKey, addDaysKey } from "@/components/utils/failedDeliveryList";
import { edmontonTodayKey } from "@/components/utils/albertaTime";
import { invalidateRefundBannerReads } from "@/components/utils/refundBannerReads";
import { getStoreColor, getContrastColor } from "@/components/utils/colorGenerator";
import { getPolylineColorForDriver } from "@/components/utils/polylineColors";
import { resolveSecondaryLocationPatient } from "@/components/utils/secondaryLocationPatient";
import { resolveStoreReturnPatient } from "@/components/utils/returnPatientResolver";
import CallButtonWithText from "@/components/common/CallButtonWithText";
import { offlineDB } from "@/components/utils/offlineDatabase";
import { findExistingReturnDelivery, buildMergedReturnNotes, returnDateTag, resolveFailedPatientName } from "@/components/utils/returnDeliveryBuilder";
import { redeliveryNoteText } from "@/components/common/stopCardActionHelpers";
import FailedDeliveryConfirmDialog from "./FailedDeliveryConfirmDialog";

// ── FAILED DELIVERIES PANEL (owner feature, Dec 29 2026) ────────────────────
// OWNER SPEC: long-pressing the stats card's green plus opens one card per
// failed delivery (last-failure date, driver, COD, notes), each with a Retry and
// a Return. Drivers only ever see their own (the hook scopes the list); the App
// Owner sees every driver and the action lands on THAT delivery's driver's route
// without switching the view.
//
// DATE (owner rule): the action uses the date the dashboard is showing, stepping
// to the next date only when that driver's route for it is finished. A failure
// from days ago while the owner is on today therefore lands on today.
//
// A card leaves the list the moment its retry or return exists, because both now
// stamp the durable link fields the list reads (retried_at / retry_delivery_id /
// returned_at).

const dayLabel = (key) => {
  const m = String(key || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return key || '';
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0);
  return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: '2-digit' });
};

export default function FailedDeliveriesDialog({
  open, onClose, items = [], currentUser, selectedDateKey,
  stores = [], appUsers = [], patients = [],
  setIsEntityUpdating, updateDeliveriesLocally, onChanged
}) {
  const [busyId, setBusyId] = useState(null);
  const [busyKind, setBusyKind] = useState(null);
  const todayKey = useMemo(() => edmontonTodayKey(), []);

  const storeById = useMemo(() => new Map((stores || []).map((s) => [String(s?.id), s])), [stores]);
  // OWNER REQUEST (Dec 31 2026): the call button beside Retry is the stop card's
  // own button, so it needs the same patient record — the number AND sms_primary,
  // which is what decides whether the "T" (hold to text) shows at all.
  const patientById = useMemo(() => new Map((patients || []).filter(Boolean).map((p) => [String(p.id), p])), [patients]);
  // OWNER REPORT (Dec 31 2026): the call button was missing on Teresa Mclean's
  // card, because the panel's patients prop only holds the patients the dashboard
  // has loaded and a failure can be a week old. Any patient id it does not carry
  // is filled from the offline patient cache instead — the same store the rest of
  // the app reads, so this costs no server read and works with no signal.
  const [cachedPatients, setCachedPatients] = useState({});
  useEffect(() => {
    if (!open) return;
    const missing = [...new Set((items || [])
      .map((it) => String(it?.patient_id || ''))
      .filter((id) => id && !patientById.has(id) && !cachedPatients[id]))];
    if (!missing.length) return;
    let cancelled = false;
    (async () => {
      try {
        const rows = await offlineDB.getByIds(offlineDB.STORES.PATIENTS, missing);
        if (cancelled || !Array.isArray(rows) || !rows.length) return;
        setCachedPatients((prev) => {
          const next = { ...prev };
          rows.forEach((row) => { if (row?.id) next[String(row.id)] = row; });
          return next;
        });
      } catch { /* the button simply stays hidden for that card */ }
    })();
    return () => { cancelled = true; };
  }, [open, items, patientById, cachedPatients]);
  // AppUser ids and auth ids are two different things in this app, so index both.
  const userByKey = useMemo(() => {
    const map = new Map();
    for (const u of appUsers || []) {
      if (!u) continue;
      if (u.id) map.set(String(u.id), u);
      if (u.user_id) map.set(String(u.user_id), u);
    }
    return map;
  }, [appUsers]);

  // OWNER REPORT (Dec 29 2026): "the proper coloring for the driver names and
  // the coloring for the store badges". Driver colour comes from the same helper
  // the map legend and polylines use (sort_order first, id hash after), and the
  // store badge uses the store's own colour, so a card matches the map.
  const driverBadge = (driverId, name) => {
    const user = userByKey.get(String(driverId || ''));
    const colour = getPolylineColorForDriver(user?.id || driverId || name || '', user?.sort_order);
    return (
      <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold"
        style={{ background: colour, color: getContrastColor(colour) }}>
        {name || user?.full_name || 'Driver'}
      </span>
    );
  };

  // OWNER SPEC (Dec 29 2026): "Combine the Store badge and Tr# into a single
  // store colored badge. IE: LD64 & CW25". The store badge IS the tracking
  // number now — one pill in the store's own colour reading abbreviation + TR
  // digits (LD64, CW25), so a card carries one identifier instead of a store
  // pill plus loose TR# text. A delivery with no store keeps the plain TR# text.
  const storeTrBadge = (store, trackingNumber) => {
    const colour = getStoreColor(store);
    const abbr = String(store?.abbreviation || '').trim();
    const tr = String(trackingNumber || '').trim();
    const label = abbr ? `${abbr}${tr}` : (tr ? `TR#${tr}` : String(store?.name || 'Store'));
    return (
      <span className="inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums"
        style={{ background: colour, color: getContrastColor(colour) }}>
        {label}
      </span>
    );
  };

  // The driver's own route for the date the action would land on, so the
  // finished-route rule is decided from real data, not from the dashboard's
  // currently selected driver.
  const routeDeliveriesFor = async (driverId, dateKey) => {
    try {
      const rows = await base44.entities.Delivery.filter({ driver_id: driverId, delivery_date: dateKey });
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];
    }
  };

  const finish = (message) => {
    toast.success(message);
    invalidateRefundBannerReads?.();
    onChanged?.();
  };

  // ── ROUTE WORK AFTER A CONFIRMED ACTION (owner request Dec 29 2026) ────────
  // OWNER: "when the dialogue closes after a single retry or return was
  // confirmed we need to optimize and polyline the route(s)." A retry from this
  // panel used to only create the row: the stop landed on the driver's route
  // with no sequencing and no geometry. Each confirmed retry now records the
  // driver+date it landed on, and when the panel closes one optimization pass
  // runs per recorded route. The pass is the coordinator's, so it sequences and
  // then repolylines through the single generator, exactly like the stop card's
  // Retry. A Return needs nothing queued: handleCreateReturn already runs the
  // optimizer in contest mode for its route (and a merged return changes no stop,
  // so it deliberately re-optimizes nothing).
  const pendingRouteWorkRef = useRef(new Map());
  // Synchronous re-entry lock: React state updates are async, so two taps in the
  // same tick both passed the old busyId check and created two rows.
  const executingRef = useRef(false);

  const queueRouteWork = (driverId, dateKey, driverName) => {
    if (!driverId || !dateKey) return;
    pendingRouteWorkRef.current.set(`${driverId}|${dateKey}`, {
      driverId: String(driverId), dateKey: String(dateKey).slice(0, 10), driverName: driverName || ''
    });
  };

  const flushRouteWork = () => {
    const jobs = [...pendingRouteWorkRef.current.values()];
    pendingRouteWorkRef.current.clear();
    if (!jobs.length) return;
    (async () => {
      for (const job of jobs) {
        try {
          const rows = await routeDeliveriesFor(job.driverId, job.dateKey);
          if (!rows.length) continue;
          const isToday = job.dateKey === todayKey;
          const result = await performRouteOptimization({
            driverId: job.driverId,
            deliveryDate: job.dateKey,
            deliveries: rows,
            patients: patients || null,
            stores: stores || null,
            appUsers: appUsers || null,
            source: 'failed_delivery_retry',
            bypassDriverStatus: true,
            preserveExistingOrder: false,
            // OWNER RULE (Dec 18 2026): a future date ignores the driver's live
            // location, so the fix is only handed in for today's route.
            currentLocation: isToday ? await readDriverLocation(job.driverId) : null,
            clearNextDeliveryLock: true,
            awaitServerWrite: true,
            forceRegenerate: false,
            sequenceActiveOnly: true,
            // A retry that landed on another day is a FUTURE route: its pending
            // stops need planned polylines too.
            includePendingPolylines: !isToday
          });
          if (!result?.success) {
            console.warn('[FailedDeliveries] route work did not complete:', result?.error || result?.reason || 'unknown');
            continue;
          }
          toast.success(`Route re-optimized for ${job.driverName || 'the driver'} · ${dayLabel(job.dateKey)}`);
        } catch (e) {
          console.warn('[FailedDeliveries] route work failed:', e?.message || e);
        }
      }
    })();
  };

  // OWNER: "when the last item is retired or returned in the dialogue it closes."
  const closePanel = () => {
    flushRouteWork();
    onClose?.();
  };

  const wasLastCard = (item) => !(items || []).some((i) => String(i?.id) !== String(item?.id));

  // ── PLAN, THEN CONFIRM (owner request Dec 29 2026) ─────────────────────────
  // Nothing is created on the first tap any more. A tap works out exactly what
  // would happen — the date it lands on, the store Return stop, whether it merges
  // into an existing return, the real patient behind a hospital drop and the
  // notes that will be written — and shows the same confirm panel the stop card
  // uses. Confirm runs it, Cancel touches nothing.
  const [plan, setPlan] = useState(null);

  const patientFor = (item) => {
    const pid = String(item?.patient_id || item?.delivery?.patient_id || '');
    return (patients || []).find((p) => String(p?.id) === pid) || null;
  };

  const planRetry = async (item) => {
    if (busyId) return;
    setBusyId(item.id); setBusyKind('retry');
    try {
      const driverId = item.driver_id || item.delivery?.driver_id;
      const startKey = String(selectedDateKey || todayKey).slice(0, 10);
      const sameDay = await routeDeliveriesFor(driverId, startKey);
      const targetKey = resolveActionDateKey({ selectedDateKey: startKey, driverRouteDeliveries: sameDay, todayKey });
      // A retry landing on another day is checked against THAT day's route too,
      // so a finished tomorrow is not handed another stop.
      let finalKey = targetKey;
      if (targetKey !== startKey) {
        const nextDay = await routeDeliveriesFor(driverId, targetKey);
        finalKey = resolveActionDateKey({ selectedDateKey: targetKey, driverRouteDeliveries: nextDay, todayKey });
      }
      const realPatient = await resolveSecondaryLocationPatient({ delivery: item.delivery, patients: patients || [] });
      setPlan({
        action: 'retry', item, driverId, targetKey: finalKey, selectedKey: startKey,
        stepped: finalKey !== startKey, realPatient,
        driver: userByKey.get(String(driverId || '')),
        store: storeById.get(String(item.store_id || item.delivery?.store_id || '')) || null,
        patient: realPatient || patientFor(item),
        notesPreview: redeliveryNoteText(item.delivery, finalKey),
        // OWNER REQUEST (Dec 29 2026): "the only thing missing on the Retry and
        // Return confirmations are the added notes to the original failed
        // deliveries, '[Retried] [date]'." The failed stop's own note is now
        // previewed beside the redelivery's notes, built by the same helper the
        // write uses.
        failedNotePreview: retriedStampText(item.delivery?.delivery_date, finalKey)
      });
    } catch (e) {
      toast.error(e?.message || 'Could not prepare this retry');
    } finally {
      setBusyId(null); setBusyKind(null);
    }
  };

  const executeRetry = async () => {
    if (!plan || executingRef.current) return;
    const { item, driverId, targetKey: finalKey, realPatient } = plan;
    executingRef.current = true;
    setBusyId(item.id); setBusyKind('retry');
    try {
      // OWNER REPORT (Dec 29 2026): "i also got double additions for both the
      // retries I just did." ROOT CAUSE: the panel called
      // base44.entities.Delivery.create(draft) and THEN createDeliveryLocal with
      // the created row. createDeliveryLocal is itself an offline-first creator:
      // it writes IDB, queues a create mutation and then POSTs the row to the
      // server on its own, so every retry from this panel landed TWICE. It is now
      // created exactly once, through createDeliveryLocal, the same call the stop
      // card's Retry uses; that returns the real server record when online (real
      // id for the link fields) and the local row plus a queued mutation when not.
      const draft = buildRetryDelivery(item.delivery, item.tracking_number || item.delivery?.tracking_number, item.delivery?.delivery_date, finalKey);
      // OWNER REPORT (Dec 29 2026): "Juanita Ferris was not created as her
      // actual patient delivery instead it recreated the Royal Alec Hospital(CW)
      // stop." w808 carried only the NAME, and patient_name is not even a
      // Delivery field, so the redelivery stayed filed against the hospital
      // placeholder patient and the map drew the hospital stop again. patient_id
      // is the one patient field the entity has, so a secondary-location drop
      // resolves back to the real patient's own record and the RETRY is filed
      // under that record. (The confirm panel already showed her record's
      // address; this is what makes the created stop match it.)
      if (realPatient?.id) draft.patient_id = realPatient.id;
      if (realPatient?.full_name) draft.patient_name = realPatient.full_name;
      // Idempotency: if this failure already has a retry, never make a second.
      const liveOriginal = await base44.entities.Delivery.get(item.id).catch(() => null);
      if (liveOriginal?.retry_delivery_id) {
        setPlan(null);
        finish('That delivery already has a retry');
        return;
      }
      const created = await createDeliveryLocal(draft);
      const newId = String(created?.id || created?.data?.id || '');
      if (!newId) throw new Error('The redelivery was not created');

      const amount = Number(item.delivery?.cod_total_amount_required || 0) || 0;
      const nowIso = new Date().toISOString();
      // OWNER REQUEST (Dec 29 2026): the failed delivery keeps the dated note it
      // has always carried from the stop card's Retry — "[Retried] Today" when
      // the retry lands today, otherwise the real date ("[Retried] Dec 30, 26").
      // This panel only stamped the link fields, so a retry made here left the
      // failed stop with no note of it. Written in the same patch as the stamp.
      const liveNotes = String(liveOriginal?.delivery_notes ?? item.delivery?.delivery_notes ?? '').trim();
      const retriedLine = retriedStampText(item.delivery?.delivery_date, finalKey);
      const patchedNotes = liveNotes.includes('[Retried]')
        ? liveNotes
        : (liveNotes ? `${liveNotes}\n${retriedLine}` : retriedLine);
      const patch = {
        retried_at: nowIso,
        retry_delivery_id: newId,
        ...(patchedNotes !== liveNotes ? { delivery_notes: patchedNotes } : {}),
        ...(amount > 0 ? { cod_retried_at: nowIso, cod_retry_delivery_id: newId, cod_retried_amount: amount } : {})
      };
      updateDeliveryLocal(item.id, patch, { skipSmartRefresh: true }).catch(() => null);
      await base44.entities.Delivery.update(item.id, patch).catch(() => null);
      if (amount > 0) {
        syncDeliverySquareCod(newId, {
          status: 'in_transit',
          cod_total_amount_required: amount,
          patient_name: item.patient_label || item.patient_name || item.delivery?.patient_name || '',
          delivery_date: finalKey,
          store_id: item.store_id || item.delivery?.store_id
        }).catch(() => null);
      }
      setPlan(null);
      queueRouteWork(driverId, finalKey, item.driver_name);
      finish(`Re-added to ${item.driver_name || 'the driver'}'s route for ${dayLabel(finalKey)}`);
      if (wasLastCard(item)) closePanel();
    } catch (e) {
      toast.error(e?.message || 'Could not retry this delivery');
    } finally {
      executingRef.current = false;
      setBusyId(null); setBusyKind(null);
    }
  };

  const planReturn = async (item) => {
    if (busyId) return;
    setBusyId(item.id); setBusyKind('return');
    try {
      const driverId = item.driver_id || item.delivery?.driver_id;
      const startKey = String(selectedDateKey || todayKey).slice(0, 10);
      const sameDay = await routeDeliveriesFor(driverId, startKey);
      const targetKey = resolveActionDateKey({ selectedDateKey: startKey, driverRouteDeliveries: sameDay, todayKey });
      const store = storeById.get(String(item.store_id || item.delivery?.store_id || '')) || null;
      // Every return is filed against the store's own "<Store> Return" patient,
      // exactly like the stop card, so it merges instead of opening a second stop.
      const returnPatient = await resolveStoreReturnPatient({
        store, storeId: item.store_id || item.delivery?.store_id, patients: patients || []
      });
      if (!returnPatient) throw new Error('Could not open the store Return stop');
      const realPatient = await resolveSecondaryLocationPatient({ delivery: item.delivery, patients: patients || [] });
      const routeDeliveries = await routeDeliveriesFor(driverId, targetKey);
      const existingReturn = findExistingReturnDelivery({
        allDeliveries: routeDeliveries, originalDelivery: item.delivery, returnPatient, routeDate: targetKey
      }) || null;
      const failedName = realPatient?.full_name || item.patient_label || resolveFailedPatientName({ originalDelivery: item.delivery, patients: patients || [] });
      setPlan({
        action: 'return', item, driverId, targetKey, selectedKey: startKey, stepped: targetKey !== startKey,
        store, returnPatient, realPatient, routeDeliveries, existingReturn,
        driver: userByKey.get(String(driverId || '')),
        patient: realPatient || patientFor(item),
        notesPreview: existingReturn
          ? buildMergedReturnNotes(existingReturn.delivery_notes, failedName, item.delivery?.delivery_date)
          : `For: ${failedName}${returnDateTag(item.delivery?.delivery_date)}\n(RTN)`,
        failedNotePreview: returnedStampText(item.delivery?.delivery_date, targetKey)
      });
    } catch (e) {
      toast.error(e?.message || 'Could not prepare this return');
    } finally {
      setBusyId(null); setBusyKind(null);
    }
  };

  const executeReturn = async () => {
    if (!plan || executingRef.current) return;
    const { item, driverId, targetKey, store, returnPatient, realPatient, routeDeliveries } = plan;
    executingRef.current = true;
    setBusyId(item.id); setBusyKind('return');
    try {
      await handleCreateReturn(
        { originalDelivery: item.delivery, returnPatient, store, targetDate: targetKey, dmrReturn: false,
          failedPatientNameOverride: realPatient?.full_name || '' },
        {
          currentUser,
          deliveries: routeDeliveries,
          patients: patients || [],
          appUsers: appUsers || [],
          stores: stores || [],
          setIsEntityUpdating: setIsEntityUpdating || (() => {}),
          forceRefreshDriverDeliveries: async () => {},
          updateDeliveriesLocally: updateDeliveriesLocally || (() => {}),
          preferredTravelMode: 'driving'
        }
      );
      setPlan(null);
      // Nothing queued: handleCreateReturn already optimized and repolylined
      // this route (a merged return changes no stop, so it rightly does not).
      finish(`Return created for ${item.driver_name || 'the driver'} on ${dayLabel(targetKey)}`);
      if (wasLastCard(item)) closePanel();
    } catch (e) {
      toast.error(e?.message || 'Could not create the return');
    } finally {
      executingRef.current = false;
      setBusyId(null); setBusyKind(null);
    }
  };



  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) closePanel(); }}>
      <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto p-0">
        <DialogHeader className="sticky top-0 z-10 border-b border-surface bg-card px-4 py-3">
          <DialogTitle className="flex items-center gap-2 text-sm font-semibold text-body">
            <AlertTriangle className="h-4 w-4 text-red-600" />
            Failed deliveries needing a retry or return
            <span className="ml-auto rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-bold text-red-700 dark:bg-red-900/30 dark:text-red-300">
              {items.length}
            </span>
          </DialogTitle>
          <p className="mt-1 text-[11px] leading-snug text-label">
            Last 7 days. A card leaves this list the moment its retry or return exists.
          </p>
        </DialogHeader>

        <div className="space-y-2 px-3 py-3">
          {items.length === 0 &&
            <p className="py-8 text-center text-xs text-label">Nothing outstanding.</p>}
          {items.map((item) => {
            const store = storeById.get(String(item.store_id || ''));
            const working = busyId === item.id;
            const callPatient = patientById.get(String(item.patient_id || '')) || cachedPatients[String(item.patient_id || '')] || null;
            // Same rule the stop card follows: no number, no button.
            const callPhone = callPatient?.phone || item.delivery?.patient_phone || '';
            return (
              <div key={item.id} className="rounded-lg border border-surface bg-card px-2.5 py-2">
                {/* OWNER SPEC (Dec 29 2026): "we have a lot of extra space on the
                    left of each card, can we inline the Retry and return buttons
                    on the right side. This button row will include 2 text rows
                    for the items on the left. Patient Name TR# / Failed Date and
                    driver badge." So one row: two text lines on the left, the two
                    actions inline on the right, and no dead column between them. */}
                {/* OWNER REQUEST (Dec 31 2026): "align the retry and return
                    buttons to the right but at the bottom of each card and then
                    at the top right corner of each card we will place the
                    driver's name and tracking number badges on the same row but
                    at the top right corner fully right aligned and then beside
                    the retry button we will add a phone call Button exact same
                    button we use on the stop cards with the same ability for tap
                    and hold to text with the T visible as well for texting".
                    So the card is now three stacked rows: name left with the two
                    badges hard right, then the failed date (and COD), then the
                    actions hard right at the bottom with the stop card's own
                    call button leading them. */}
                <div className="flex items-start justify-between gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold text-body">
                    {item.patient_label || item.patient_name || 'Patient'}
                  </span>
                  {/* OWNER REQUEST (Dec 31 2026): "I was hoping the button to be
                      tight up against the badges with no Gap row between them."
                      The call button now lives in the badge row itself and the
                      wrapper carries NO gap, so its right edge touches the first
                      badge with nothing between them; the badges keep their own
                      6px spacing. Retry and Return keep the bottom row. */}
                  <div className="ml-auto flex shrink-0 items-center justify-end">
                    {callPhone &&
                      <CallButtonWithText
                        size="compact"
                        phone={callPhone}
                        patient={callPatient}
                        patientName={item.patient_label || item.patient_name || ''}
                        ariaLabel="Call customer"
                      />}
                    <div className="ml-1.5 flex items-center gap-1.5">
                      {driverBadge(item.driver_id, item.driver_name)}
                      {storeTrBadge(store || (item.delivery?.store_name ? { name: item.delivery.store_name } : null), item.tracking_number)}
                    </div>
                  </div>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-label">
                  <span className="whitespace-nowrap">Failed {dayLabel(item.delivery_date)}</span>
                  {item.cod_amount > 0 &&
                    <span className="whitespace-nowrap font-semibold text-red-600 dark:text-red-400">COD ${item.cod_amount.toFixed(2)}</span>}
                </div>
                {item.notes &&
                  <p className="mt-1.5 whitespace-pre-wrap break-words text-[11px] leading-snug text-label">{item.notes}</p>}
                <div className="mt-2 flex items-center justify-end gap-1.5">
                  <Button type="button" size="sm" disabled={working}
                    onClick={() => planRetry(item)}
                    className="h-8 bg-sky-600 px-2.5 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-60">
                    <RotateCcw className="mr-1 h-3.5 w-3.5" />
                    {working && busyKind === 'retry' ? 'Retrying…' : 'Retry'}
                  </Button>
                  <Button type="button" size="sm" disabled={working}
                    onClick={() => planReturn(item)}
                    className="h-8 bg-emerald-600 px-2.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60">
                    <Undo2 className="mr-1 h-3.5 w-3.5" />
                    {working && busyKind === 'return' ? 'Returning…' : 'Return'}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
        <FailedDeliveryConfirmDialog
          plan={plan}
          isWorking={!!busyId}
          onCancel={() => setPlan(null)}
          onConfirm={() => (plan?.action === 'return' ? executeReturn() : executeRetry())}
        />
      </DialogContent>
    </Dialog>
  );
}
