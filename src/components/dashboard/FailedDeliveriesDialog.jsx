import React, { useMemo, useState } from "react";
import { base44 } from "@/api/base44Client";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { AlertTriangle, RotateCcw, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { buildRetryDelivery } from "@/components/common/stopCardActionHelpers";
import { createDeliveryLocal, updateDeliveryLocal } from "@/components/utils/offlineMutations";
import { syncDeliverySquareCod } from "@/components/utils/squareCodSync";
import { handleCreateReturn } from "@/components/dashboard/handleCreateReturn";
import { resolveActionDateKey, addDaysKey } from "@/components/utils/failedDeliveryList";
import { edmontonTodayKey } from "@/components/utils/albertaTime";
import { invalidateRefundBannerReads } from "@/components/utils/refundBannerReads";
import { getStoreColor, getContrastColor } from "@/components/utils/colorGenerator";
import { getPolylineColorForDriver } from "@/components/utils/polylineColors";
import { resolveSecondaryLocationPatient } from "@/components/utils/secondaryLocationPatient";
import { resolveStoreReturnPatient } from "@/components/utils/returnPatientResolver";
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
        notesPreview: redeliveryNoteText(item.delivery, finalKey)
      });
    } catch (e) {
      toast.error(e?.message || 'Could not prepare this retry');
    } finally {
      setBusyId(null); setBusyKind(null);
    }
  };

  const executeRetry = async () => {
    if (!plan || busyId) return;
    const { item, driverId, targetKey: finalKey, realPatient } = plan;
    setBusyId(item.id); setBusyKind('retry');
    try {
      const draft = buildRetryDelivery(item.delivery, item.tracking_number || item.delivery?.tracking_number, item.delivery?.delivery_date, finalKey);
      // The stop keeps its own location (a patient stop's coordinates come from
      // its patient record) and carries the real patient's name for labels.
      if (realPatient?.full_name) draft.patient_name = realPatient.full_name;
      const created = await base44.entities.Delivery.create(draft);
      const newId = String(created?.id || '');
      if (!newId) throw new Error('The redelivery was not created');
      createDeliveryLocal({ ...draft, ...created }).catch(() => null);

      const amount = Number(item.delivery?.cod_total_amount_required || 0) || 0;
      const nowIso = new Date().toISOString();
      const patch = {
        retried_at: nowIso,
        retry_delivery_id: newId,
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
      finish(`Re-added to ${item.driver_name || 'the driver'}'s route for ${dayLabel(finalKey)}`);
    } catch (e) {
      toast.error(e?.message || 'Could not retry this delivery');
    } finally {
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
          ? buildMergedReturnNotes(existingReturn.delivery_notes, failedName)
          : `For: ${failedName}${returnDateTag(item.delivery?.delivery_date)}\n(RTN)`
      });
    } catch (e) {
      toast.error(e?.message || 'Could not prepare this return');
    } finally {
      setBusyId(null); setBusyKind(null);
    }
  };

  const executeReturn = async () => {
    if (!plan || busyId) return;
    const { item, driverId, targetKey, store, returnPatient, realPatient, routeDeliveries } = plan;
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
      finish(`Return created for ${item.driver_name || 'the driver'} on ${dayLabel(targetKey)}`);
    } catch (e) {
      toast.error(e?.message || 'Could not create the return');
    } finally {
      setBusyId(null); setBusyKind(null);
    }
  };



  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose?.(); }}>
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
            return (
              <div key={item.id} className="rounded-lg border border-surface bg-card px-2.5 py-2">
                {/* OWNER SPEC (Dec 29 2026): "we have a lot of extra space on the
                    left of each card, can we inline the Retry and return buttons
                    on the right side. This button row will include 2 text rows
                    for the items on the left. Patient Name TR# / Failed Date and
                    driver badge." So one row: two text lines on the left, the two
                    actions inline on the right, and no dead column between them. */}
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
                      <span className="min-w-0 truncate text-sm font-semibold text-body">
                        {item.patient_label || item.patient_name || 'Patient'}
                      </span>
                      {storeTrBadge(store || (item.delivery?.store_name ? { name: item.delivery.store_name } : null), item.tracking_number)}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-label">
                      <span className="whitespace-nowrap">Failed {dayLabel(item.delivery_date)}</span>
                      {driverBadge(item.driver_id, item.driver_name)}
                      {item.cod_amount > 0 &&
                        <span className="whitespace-nowrap font-semibold text-red-600 dark:text-red-400">COD ${item.cod_amount.toFixed(2)}</span>}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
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
                {item.notes &&
                  <p className="mt-1.5 whitespace-pre-wrap break-words text-[11px] leading-snug text-label">{item.notes}</p>}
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
