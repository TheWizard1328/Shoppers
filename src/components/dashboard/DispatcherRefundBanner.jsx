import React, { useEffect, useMemo, useState } from "react";
import ReactDOM from "react-dom";
import { base44 } from "@/api/base44Client";
import { Button } from "@/components/ui/button";
import { AlertTriangle, X, Receipt, Pill, User, Store } from "lucide-react";
import BarcodeThumb from "@/components/deliveries/BarcodeThumb";
import { generateDriverColor, getContrastColor } from "@/components/utils/colorGenerator";
import { isAppOwner } from "@/components/utils/userRoles";
import { refundBadgeScope } from "@/components/utils/refundBadgeVisibility";
import { isCodRefundRequested } from "@/components/square/codRefundState";
import { hasReturnRecorded } from "@/components/utils/refundReturnGate";
import { isPinnedAppOwnerViewer } from "@/components/utils/portalWatchers";
import { useAppData } from "@/components/utils/AppDataContext";
import { markFailedCodRefunded } from "@/components/square/useSquareBalancesSummary";
import {
  getRefundInputs,
  getPatientDeliveriesForRefund,
  getPatientNameForRefund,
  subscribeRefundRefresh,
  invalidateRefundBannerReads,
} from "@/components/utils/refundBannerReads";
import { refundCodDelivery } from "@/components/square/codTenderActions";
import { buildRetryDelivery } from "@/components/common/stopCardActionHelpers";
import { createDeliveryLocal, updateDeliveryLocal } from "@/components/utils/offlineMutations";
import { syncDeliverySquareCod } from "@/components/utils/squareCodSync";
import { getLinkedStoreLocationMap, filterRowsToSquareLinkedStores } from "@/components/square/squareStoreLink";
import { toast } from "sonner";

// OWNER RULE (Nov 29 2026, trigger revised Dec 24 2026): a failed COD delivery
// that has had its RETURN button clicked and has not been marked Refunded on the
// Square Balances page puts a banner at the top of the assigned dispatcher's
// screen. Failure alone is no longer enough: a failed COD can still be collected
// on a successful retry, so the badge waits for the return (see
// utils/refundReturnGate.js for the owner's wording and the exact markers).
// Clicking it opens the patient details, the delivery date and the receipt /
// Rx barcode images so the refund can be sorted out.
// OWNER REQUEST (Dec 15 2026): "i need this 14 day look back to be 30 days so I
// can still use it for testing and fixing this feature." A failed COD ages out
// of the badge when the window rolls past it, so the window is 30 days.
const LOOKBACK_DAYS = 30;

function dayKey(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtDate(value) {
  const key = String(value || '').slice(0, 10);
  const d = new Date(`${key}T12:00:00`);
  if (!Number.isFinite(d.getTime())) return key || '—';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' });
}

function fmtTime(value) {
  if (!value) return '';
  if (typeof value === 'string' && /^\d{2}:\d{2}/.test(value)) {
    const [h, m] = value.split(':').map(Number);
    const d = new Date();
    d.setHours(h, m, 0, 0);
    return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : '';
}

// "Attempted on: Nov 29, 26 - 3:42 PM"
function attemptedAt(delivery) {
  const datePart = fmtDate(delivery?.delivery_date);
  const time = fmtTime(delivery?.actual_delivery_time) || fmtTime(delivery?.updated_date) || fmtTime(delivery?.created_date);
  return time ? `${datePart} - ${time}` : datePart;
}

export default function DispatcherRefundBanner({ currentUser, inline = false, fluid = false, compact = false }) {
  const appData = useAppData?.() || {};
  const patientsList = appData.patients || [];
  const driversList = appData.drivers || appData.appUsers || [];
  const storesList = appData.stores || [];
  const [rows, setRows] = useState([]);
  const [open, setOpen] = useState(false);
  // OWNER REQUEST (Dec 14 2026): "clicking a barcode should enlarge it enough
  // centered on the screen so it can be scanned with a bar code scanner."
  // zoom holds the tapped barcode; the lightbox renders it at full width with
  // fit so every bar survives the scale-up.
  const [zoom, setZoom] = useState(null);
  // OWNER REQUEST (Dec 14 2026): "the 'Failed CODs needing a refund' panel
  // should be centered on the map area of the screen not the entire viewport
  // area." The dashboard map is the Leaflet container, so the overlay is sized
  // to that element's rectangle and its dialog centres inside it. Falls back to
  // the whole viewport when no map is mounted (banner on another page).
  const [mapRect, setMapRect] = useState(null);
  // OWNER RULE (Nov 29 2026): drivers never see this, the App Owner sees every
  // store, and a store dispatcher only sees failed deliveries for their stores.
  const owner = isAppOwner(currentUser);
  // OWNER REQUEST (Dec 14 2026): "i need the dispatchers to see this red COD
  // refund badge on the dashboard centered at the top of the map." Store owners
  // run the same store-scoped interface, so they get it too.
  // OWNER REPORT (Dec 19 2026): "now for the Refund requested badge pills, I
  // need them to show up on the Dashboard and Square Balances page of non mobile
  // devices or wider screened mobile/tablet for me the App Owner." The App
  // Owner's own account carries the driver role too (app_roles ['admin',
  // 'driver']), and the driver exclusion ran FIRST, so the badge was hidden from
  // him on every screen while it showed for dispatchers. The App Owner and an
  // app admin always see it; a plain driver account still never does.
  // OWNER RULE (Dec 19 2026): "Riyaz should not be seeing the Refund requested
  // badges." Riyaz carries app_roles ['admin','driver'] and no stores, and the
  // w369 rule ("the App Owner and an app admin always see it") let every app
  // admin through. Visibility is now the App Owner plus the store's own accounts
  // only, decided in one pure helper so the gate is testable.
  const refundScope = refundBadgeScope({
    isOwner: owner,
    isPinnedOwner: isPinnedAppOwnerViewer(currentUser),
    roles: currentUser?.app_roles,
    storeIds: currentUser?.store_ids,
  });
  const allowed = refundScope.allowed;
  // OWNER REPORT (Dec 15 2026): "I have but 1 missing refund COD for Meadows that
  // seems to be showing up for A store Owner not for Meadows. The Kingsway/beverly
  // owner is seeing this missing COD refund notification." The see-every-store
  // bypass used isAppOwner(), which is true for the owner-TEST logins
  // (wizardworxx@gmail.com) as well as for the pinned owner — and that test login
  // IS the Kingsway/Beverly store owner, so it was shown every store's failed COD,
  // Meadows included. Store scoping is pinned-owner-only (the same rule
  // portalWatchers uses), so a store account stays inside its own store_ids
  // whatever else the account is treated as.
  const seesEveryStore = refundScope.seesEveryStore;
  const myStoreIds = refundScope.storeIds;

  useEffect(() => {
    if (!allowed) return;
    let cancelled = false;
    const load = async () => {
      try {
        // OWNER REQUEST (Dec 18 2026): "with this refund requested there is
        // supposed to be the red pending request badge at the top of the
        // dashboard for the affected dispatcher to let them know of the refund
        // needed." A driver picking the Refund collection type stamps
        // cod_refund_requested on the delivery, so the same badge picks it up
        // with one extra query.
        // OWNER REPORT (Dec 21 2026): reads are offline-first again. These three
        // used to be fetched by every mounted copy of this banner on every write
        // event; they now come from the shared reader (one read pair per minute
        // for the whole app, one in-flight promise shared by simultaneous mounts).
        const { failed, marks, refundReqs } = await getRefundInputs();
        const floor = new Date();
        floor.setDate(floor.getDate() - LOOKBACK_DAYS);
        const floorKey = dayKey(floor);
        const needed = (failed || []).filter((d) => {
          if (!d || !d.id) return false;
          const amount = Number(d.cod_total_amount_required || 0) || Number(d.cod_retried_amount || 0);
          if (!(amount > 0)) return false;
          const dateKey = String(d.delivery_date || '').slice(0, 10);
          if (!dateKey || dateKey < floorKey) return false;
          if (marks?.[String(d.id)]) return false;          // already marked refunded
          if (String(d.cod_refunded_at || '')) return false;
          const notes = String(d.delivery_notes || '');
          // OWNER RULE (Dec 24 2026): the RETURN is the trigger, not the failure.
          // "a refund request should only be sent out to the dispatchers and app
          // owner if the failed delivery has had its return button clicked because
          // we are still able to collect on those failed cods if the delivery is
          // retried successfully later." A failed COD keeps its money until the Rx
          // is actually coming back, so it no longer raises a badge on failure
          // alone. This used to CLEAR on a return; it now REQUIRES one.
          if (!hasReturnRecorded(d)) return false;
          // OWNER RULE (Nov 29 2026): a [Retried] failed delivery is handled by
          // the retry, so it must not appear as needing a refund. A hand-typed
          // brace instead of a bracket ("[Retried} Nov 21, 26", Catalina Cammayo
          // Dec 15 2026) still has to clear, so the marker accepts ] } or a space.
          if (/\[retried[\s\]}]/i.test(notes)) return false;
          if (myStoreIds && !myStoreIds.includes(String(d.store_id || ''))) return false;
          return true;
        });
        // OWNER REPORT (Dec 15 2026): "This COD for Catalina Cammayo ... has a
        // successful retry on Nov 21 yet is still showing up in the list." The
        // note is not a reliable signal on its own — it can be missing, typo'd or
        // written by hand — so a stop is also cleared when a LATER delivery for the
        // same patient completed with its COD collected (or was marked a
        // redelivery) within 14 days. The retry already took the money, so there is
        // nothing to refund on the failed attempt.
        const retriedSuccessfully = async (d) => {
          const pid = d.patient_id;
          if (!pid) return false;
          try {
            const list = await getPatientDeliveriesForRefund(pid, 20);
            const base = String(d.delivery_date || '').slice(0, 10);
            if (!base) return false;
            const limit = new Date(base + 'T00:00:00');
            limit.setDate(limit.getDate() + 14);
            const limitKey = dayKey(limit);
            const puid = String(d.puid || '');
            return (Array.isArray(list) ? list : []).some((x) => {
              if (!x || x.id === d.id) return false;
              const xk = String(x.delivery_date || '').slice(0, 10);
              if (!xk || xk <= base || xk > limitKey) return false;
              if (String(x.status || '').toLowerCase() !== 'completed') return false;
              // Same PUID is the same prescription chain (Catalina's failed Nov 20
              // stop and its Nov 21 retry are both puid 'aj1'), so a completed
              // sibling means the Rx did go out. A hand-written redelivery note is
              // the fallback when either record has no PUID. An unrelated later
              // order for the same patient has a different PUID and never clears.
              const samePuid = !!puid && String(x.puid || '') === puid;
              const redelivery = /redeliver/i.test(String(x.delivery_notes || ''));
              // OWNER REPORT (Dec 24 2026): "that bevelry Fails COD is still
              // there." Marianna Stopka's $16.37 Beverly stop failed Dec 10, its
              // Rx was reissued and DELIVERED on Dec 16 for the same $16.37 — and
              // the patient paid it in cash — but the reissue carried a NEW PUID
              // (cmV -> lbO) and no redelivery note, so the retry test could not
              // see it and the row sat on the badge forever. A later completed
              // delivery for the same patient, at the same store, owing exactly
              // the same COD, with the money actually taken, is the same money
              // collected: there is nothing left to refund on the failed attempt.
              // Amount AND store AND payment are required together so an
              // unrelated later order can never clear a real refund.
              const money = (rec) => {
                const ledger = (Array.isArray(rec?.cod_payments) ? rec.cod_payments : [])
                  .reduce((sum, p) => sum + (Number(p?.amount) || 0), 0);
                if (ledger > 0) return ledger;
                const collected = Number(rec?.cod_collected_amount || 0);
                if (collected > 0) return collected;
                return rec?.cod_confirmed_collected ? Number(rec?.cod_total_amount_required || 0) : 0;
              };
              const owed = Number(d.cod_total_amount_required || 0);
              const sameMoney = owed > 0
                && Math.abs(Number(x.cod_total_amount_required || 0) - owed) < 0.005
                && String(x.store_id || '') === String(d.store_id || '')
                && money(x) >= owed - 0.005;
              return samePuid || redelivery || sameMoney;
            });
          } catch { return false; }
        };
        const survivors = [];
        for (const d of needed) {
          // eslint-disable-next-line no-await-in-loop
          if (await retriedSuccessfully(d)) continue;
          survivors.push(d);
        }
        const stillNeeded = survivors;

        // REFUND REQUESTS (owner request Dec 18 2026): deliveries a driver has
        // flagged with the Refund collection type. Same store scoping and
        // lookback as a failed COD, and they clear the same way: once the COD is
        // marked Refunded on Square Balances (cod_refunded_at or a refund mark)
        // the row drops off. A row already listed as a failed COD is never
        // duplicated.
        const alreadyListed = new Set(stillNeeded.map((d) => String(d.id)));
        const refundRows = (Array.isArray(refundReqs) ? refundReqs : []).filter((d) => {
          if (!d || !d.id || alreadyListed.has(String(d.id))) return false;
          const dateKey = String(d.delivery_date || '').slice(0, 10);
          if (!dateKey || dateKey < floorKey) return false;
          if (marks?.[String(d.id)]) return false;
          if (String(d.cod_refunded_at || '')) return false;
          if (myStoreIds && !myStoreIds.includes(String(d.store_id || ''))) return false;
          const pays = Array.isArray(d.cod_payments) ? d.cod_payments : [];
          const refundSum = pays
            .filter((pm) => String(pm?.type || '').trim().toLowerCase().startsWith('refund'))
            .reduce((sum, pm) => sum + (Number(pm?.amount) || 0), 0);
          if (!(refundSum > 0) && !(Number(d.cod_total_amount_required || 0) > 0)) return false;
          return true;
        }).map((d) => {
          const pays = Array.isArray(d.cod_payments) ? d.cod_payments : [];
          const refundSum = pays
            .filter((pm) => String(pm?.type || '').trim().toLowerCase().startsWith('refund'))
            .reduce((sum, pm) => sum + (Number(pm?.amount) || 0), 0);
          return { ...d, _refundRequested: true, _refundAmount: refundSum > 0 ? refundSum : Number(d.cod_total_amount_required || 0) };
        });
        // OWNER RULE (Dec 24 2026): "we need to make sure that the only refunds
        // that show in there are for stores that have a linked Square location.
        // Because I'm seeing one for Beverly but Beverly doesn't have a square
        // card or Square location set up for it." Every row here is cleared by
        // marking the COD refunded on the Square Balances page, and a store with
        // no linked Square location has nothing to mark, so its row could never
        // leave the badge. Beverly's $16.37 Dec 10 failed COD was exactly that.
        // Applies to both kinds of row: a driver's Refund request and a failed
        // COD whose return has been clicked. The linkage read is offline-first and
        // app-wide cached (squareStoreLink.js); if it cannot be read at all the
        // list is left alone rather than emptied.
        const linkedStores = await getLinkedStoreLocationMap();
        const combined = filterRowsToSquareLinkedStores([...stillNeeded, ...refundRows], linkedStores);

        // OWNER RULE (Nov 29 2026): never show "Patient" when a name exists.
        // Deliveries outside the loaded window have no patient record in app
        // data, so resolve any still-missing name straight from the server.
        const localName = (d) => {
          if (d.patient_name) return d.patient_name;
          const p = patientsList.find((x) => x && (x.id === d.patient_id || x.patient_id === d.patient_id));
          return p?.full_name || [p?.first_name, p?.last_name].filter(Boolean).join(' ') || '';
        };
        const fetched = {};
        const missingIds = [...new Set(combined.filter((d) => !localName(d)).map((d) => d.patient_id).filter(Boolean))];
        await Promise.all(missingIds.slice(0, 40).map(async (pid) => {
          fetched[pid] = await getPatientNameForRefund(pid);
        }));
        if (!cancelled) {
          setRows(combined.map((d) => ({ ...d, _patientLabel: localName(d) || fetched[d.patient_id] || '' })));
        }
      } catch { /* banner is advisory */ }
    };
    load();
    const id = setInterval(load, 120000);
    // OWNER RULE (Nov 29 2026): the warning and its dialog stay live over the
    // websocket — any delivery change or a refund mark on Square Balances
    // (AppSettings write) reloads the list.
    // OWNER REPORT (Dec 21 2026): that rule is why the read storm happened. Five
    // mounted copies each added three window listeners, so one delivery write ran
    // fifteen reloads and up to thirty Delivery queries. The store now owns the
    // single subscription, debounces the burst, and hands every copy the same
    // cached answer — the banner is still live, it just asks once.
    const unsubscribe = subscribeRefundRefresh(() => { if (!cancelled) load(); });
    return () => {
      cancelled = true;
      clearInterval(id);
      unsubscribe();
    };
  }, [allowed, (myStoreIds || []).join(',')]);

  useEffect(() => {
    if (!open) { setMapRect(null); return undefined; }
    const measure = () => {
      // Pick the biggest visible Leaflet container: the dashboard map, never a
      // small hidden helper map that happens to sit earlier in the DOM.
      const rects = Array.from(document.querySelectorAll('.leaflet-container'))
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 120 && r.height > 120)
        .sort((a, b) => (b.width * b.height) - (a.width * a.height));
      const r = rects[0];
      setMapRect(r ? { left: r.left, top: r.top, width: r.width, height: r.height } : null);
    };
    measure();
    const t = setTimeout(measure, 120);
    window.addEventListener('resize', measure);
    window.addEventListener('orientationchange', measure);
    return () => {
      clearTimeout(t);
      window.removeEventListener('resize', measure);
      window.removeEventListener('orientationchange', measure);
    };
  }, [open]);

  useEffect(() => {
    if (!open && !zoom) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      if (zoom) setZoom(null);
      else if (open) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, zoom]);

  const nameOf = (d) => {
    if (d._patientLabel) return d._patientLabel;
    if (d.patient_name) return d.patient_name;
    const p = patientsList.find((x) => x && (x.id === d.patient_id || x.patient_id === d.patient_id));
    return p?.full_name || [p?.first_name, p?.last_name].filter(Boolean).join(' ') || 'Patient';
  };
  // OWNER REQUEST (Dec 15 2026): "Add the Store badges next to the TR#'s" — the
  // card names the store the failed COD belongs to, using the store's own colour
  // and abbreviation like the stop cards do.
  const storeOf = (d) => {
    const id = String(d.store_id || '');
    const st = storesList.find((x) => x && (String(x.id) === id || String(x.store_id) === id));
    if (st) return st;
    return d.store_name ? { name: d.store_name, abbreviation: d.store_abbreviation || d.store_name, color: null } : null;
  };
  const driverOf = (d) => {
    if (d.driver_name) return d.driver_name;
    const u = driversList.find((x) => x && (x.user_id === d.driver_id || x.id === d.driver_id));
    return u?.user_name || u?.full_name || 'Unassigned';
  };

  const sorted = useMemo(() => rows.slice().sort((a, b) => String(b.delivery_date || '').localeCompare(String(a.delivery_date || ''))), [rows]);

  // OWNER REQUEST (Dec 19 2026): "on the Refunds requested by drivers dialogue I
  // need a way to mark any item as settled or refunded so it is cleared from the
  // refund requested list. I have this ability on the Square Balances page, now I
  // need it on the Refunds requested by drivers dialogue too. ... Only visible to
  // me the App Owner." The button runs the SAME action the Balances row would: a
  // driver's refund request takes the Refunded tender (refundCodDelivery, which
  // stamps cod_refunded_at with the original tender and retires the catalog item),
  // while a failed COD takes the manual refunded mark (markFailedCodRefunded, the
  // Failed badge click). Either way the row clears on the next load.
  const canMarkRefunded = isAppOwner(currentUser);
  // OWNER REQUEST (Dec 29 2026): "on the refund needed panel that shows me and
  // each store the refunds requested we have a refunded button ... we can also add
  // a retry button which will remove the refund request and add that delivery back
  // in again as a pending delivery for that store for the current date."
  // Retry is the store's own action (they are the ones re-sending the order), so
  // everyone who sees this panel can use it; the rows are already scoped to the
  // viewer's stores above.
  const [retryingId, setRetryingId] = useState(null);
  const retryRefund = async (d) => {
    const id = String(d?.id || '');
    if (!id || retryingId) return;
    setRetryingId(id);
    try {
      const now = new Date();
      const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      const amount = Number(d?.cod_total_amount_required || 0) || Number(d?.cod_retried_amount || 0);
      // The redelivery is the SAME builder the stop card's Retry uses (forced to
      // today), so it carries the patient, store, COD and address exactly like any
      // other retry. It is created PENDING, as the owner asked: the store routes it.
      const draft = buildRetryDelivery(d, d.tracking_number, d.delivery_date, today);
      draft.status = 'pending';
      draft.delivery_date = today;
      // OWNER REPORT (Dec 29 2026, failed-delivery panel): creating with
      // base44.entities.Delivery.create and then handing the row to
      // createDeliveryLocal adds the delivery TWICE, because createDeliveryLocal
      // is itself an offline-first creator that POSTs the row on its own. One
      // call only, exactly like the stop card's Retry.
      const created = await createDeliveryLocal(draft);
      const newId = String(created?.id || created?.data?.id || '');
      if (!newId) throw new Error('The redelivery was not created');
      // The request belongs to the failed original: clear it, drop the Refund
      // payment row, and link the redelivery so the balances math knows one
      // charge covers both (cod_retry_delivery_id is the existing retry pair).
      const kept = (Array.isArray(d.cod_payments) ? d.cod_payments : [])
        .filter((pm) => !String(pm?.type || '').toLowerCase().startsWith('refund'));
      const patch = {
        cod_refund_requested: false,
        cod_refund_requested_at: null,
        cod_refund_requested_by_name: null,
        ...(kept.length ? { cod_payments: kept } : {}),
        cod_retried_at: now.toISOString(),
        cod_retry_delivery_id: newId,
        retried_at: now.toISOString(),
        retry_delivery_id: newId,
        cod_retried_amount: amount,
        delivery_notes: `${String(d.delivery_notes || '').trim()}\n[Retried] Refund request removed — re-sent as a pending delivery for ${today}.`.trim(),
      };
      updateDeliveryLocal(id, patch, { skipSmartRefresh: true }).catch(() => null);
      await base44.entities.Delivery.update(id, patch).catch(() => null);
      // Square: the original's item retires, the redelivery owns the COD from the
      // moment it becomes active (a pending stop creates no charge, exactly like
      // any other pending COD).
      try {
        syncDeliverySquareCod(id, { status: 'failed' });
        syncDeliverySquareCod(newId, {
          status: 'pending',
          cod_total_amount_required: amount,
          patient_name: d.patient_name || '',
          delivery_date: today,
          store_id: d.store_id,
        });
      } catch { /* the reconciler sweeps this again */ }
      setRows((prev) => prev.filter((r) => String(r?.id || '') !== id));
      invalidateRefundBannerReads();
      try {
        window.dispatchEvent(new CustomEvent('deliveriesUpdated'));
        window.dispatchEvent(new CustomEvent('squareBalancesChanged'));
      } catch { /* no window */ }
      toast.success('Refund request removed — delivery added back as pending for today');
    } catch (e) {
      toast.error(e?.message || 'Could not retry that delivery');
    } finally {
      setRetryingId(null);
    }
  };
  const [markingId, setMarkingId] = useState(null);
  const markRefunded = async (d) => {
    const id = String(d?.id || '');
    if (!id || markingId) return;
    setMarkingId(id);
    try {
      if (d?._refundRequested) {
        const res = await refundCodDelivery({ deliveryId: id });
        if (!res?.ok) throw new Error(res?.message || 'Could not mark that COD refunded');
      } else {
        const markRes = await markFailedCodRefunded(id, currentUser?.id || null);
        if (!markRes || markRes.ok !== true) throw new Error(markRes?.message || 'Could not mark that COD refunded');
      }
      setRows((prev) => prev.filter((r) => String(r?.id || '') !== id));
      // The write just changed the answer, so every mounted copy drops its shared
      // copy of the list now instead of waiting out the one-minute TTL.
      invalidateRefundBannerReads();
      try {
        window.dispatchEvent(new CustomEvent('deliveriesUpdated'));
        window.dispatchEvent(new CustomEvent('squareBalancesChanged'));
      } catch { /* no window */ }
      toast.success('Marked Refunded — cleared from this list');
    } catch (e) {
      toast.error(e?.message || 'Could not mark that COD refunded');
    } finally {
      setMarkingId(null);
    }
  };
  // REFUND REQUESTS (owner request Dec 18 2026): the same red pill carries both
  // kinds of pending refund — a failed COD that still needs one, and a refund a
  // driver has explicitly requested on a stop card.
  // Counted by the delivery's own refund-request state (not only the row kind) so
  // the pill, the dialog title and every row's red badge agree (Dec 29 2026).
  const refundCount = sorted.filter((d) => d._refundRequested || isCodRefundRequested(d)).length;
  const failedCount = sorted.length - refundCount;
  const pillParts = [];
  if (refundCount > 0) pillParts.push(`${refundCount} refund${refundCount === 1 ? '' : 's'} requested`);
  if (failedCount > 0) pillParts.push(`${failedCount} failed COD${failedCount === 1 ? '' : 's'} need${failedCount === 1 ? 's' : ''} a refund`);
  const pillLabel = pillParts.join(' · ');
  const dialogTitle = refundCount > 0
    ? (failedCount > 0 ? 'Refunds needed' : 'Refunds requested by drivers')
    : 'Failed CODs needing a refund';

  if (!allowed || sorted.length === 0) return null;

  return (
    <>
      <div
        className={`${inline ? 'mx-auto w-fit my-2' : fluid ? 'mx-auto w-fit' : 'fixed top-2 left-1/2 -translate-x-1/2 z-[9000]'} flex items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-red-600 px-3 py-1.5 text-[10px] font-semibold text-white shadow-lg cursor-pointer sm:gap-2 sm:px-4 sm:text-sm`}
        onClick={() => setOpen(true)}
        role="button"
        aria-label="Refunds needed"
      >
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4" />
        {pillLabel}
        {/* OWNER REQUEST (Dec 19 2026): "on mobile give me the app owner the red
            refund badge on the top right corner for mobile on the balances page but
            just have it say 'n refund requested'". A compact pill drops the
            '· Click for more info' tail so it fits a phone's top right corner; it is
            still tappable to open the same list. */}
        {!compact &&
        <span className="font-normal opacity-90">· Click for more info</span>
        }
      </div>

      {open && ReactDOM.createPortal(
        <div
          className="fixed flex items-center justify-center"
          style={mapRect
            ? { left: mapRect.left, top: mapRect.top, width: mapRect.width, height: mapRect.height, background: 'rgba(0,0,0,0.45)', zIndex: 999999 }
            : { inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 999999 }}
          onClick={() => setOpen(false)}
        >
          {/* OWNER REQUEST (Dec 15 2026): no Close button and no footer, and the
              title no longer scrolls. The dialog is a flex column with a fixed
              header over one scrolling body, and it closes by tapping the dimmed
              map area outside it or pressing Escape. */}
          <div
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
            className="flex max-w-2xl flex-col overflow-hidden rounded-lg bg-surface shadow-xl"
            style={{ width: 'calc(100% - 1.5rem)', maxHeight: 'calc(100% - 1.5rem)' }}
          >
            {/* OWNER REQUEST (Dec 15 2026): "I still need an X at the top right
                corner so close the refund panel." The X lives in the fixed
                header (never scrolls) and only the footer stays retired. */}
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200 px-3 py-3 dark:border-slate-700 sm:px-5">
              <h3 className="text-base font-semibold flex items-center gap-2 sm:text-lg">
                <AlertTriangle className="w-5 h-5 text-red-600" />
                {dialogTitle}
              </h3>
              <Button
                variant="ghost"
                size="sm"
                aria-label="Close"
                title="Close"
                onClick={() => { setZoom(null); setOpen(false); }}
                className="-mr-2 shrink-0"
              >
                <X className="w-4 h-4" />
              </Button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-5">
            <p className="text-xs text-slate-500 dark:text-slate-400 mb-3">
              {refundCount > 0
                ? 'A driver has requested a refund on these CODs. Mark the COD Refunded on the Square Balances page — the banner clears once it is refunded.'
                : 'Record the matching Return delivery, then mark the COD Refunded on the Square Balances page. The banner clears once it is refunded.'}
            </p>
            <div className="space-y-3">
              {sorted.map((d) => {
                const amount = d._refundRequested
                  ? Number(d._refundAmount || 0)
                  : (Number(d.cod_total_amount_required || 0) || Number(d.cod_retried_amount || 0));
                const rx = Array.isArray(d.barcode_values) ? d.barcode_values.filter(Boolean) : [];
                const receipt = Array.isArray(d.receipt_barcode_values) ? d.receipt_barcode_values.filter(Boolean) : [];
                return (
                  <div key={d.id} className="rounded-lg border border-slate-200 dark:border-slate-700 p-2.5 space-y-2 sm:p-3">
                    {/* OWNER REQUEST (Dec 19 2026): "fix the refund panel layout for mobile
                        devices with narrow screens, many items are squished and
                        overlapping each other." The top row was three blocks that never
                        wrapped: a shrink-0 name block (name capped at 240px), a flex-1
                        slot holding the Refunded button, and a shrink-0 amount column.
                        On a ~340px card the name block and the amount column already used
                        the whole width, so 'Requested on: ...' ran under the button and the
                        button sat on top of 'COD to refund'. Below the sm breakpoint the
                        row is now a wrapping 2-column grid: name block left, amount column
                        right (both allowed to shrink and wrap), and the Refunded button on
                        its own full-width line underneath. From sm up it is the same
                        three-column row as before, button centred between the two. */}
                    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2 gap-y-2 sm:flex sm:justify-between">
                      <div className="min-w-0 sm:shrink-0">
                        <div className="text-sm font-semibold text-body break-words sm:truncate sm:max-w-[240px]">{nameOf(d)}</div>
                        <div className="text-xs font-semibold text-slate-600 dark:text-slate-300 break-words">
                          {d._refundRequested ? 'Requested on: ' : 'Attempted on: '}{attemptedAt(d)}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                          {/* OWNER REPORT (Dec 29 2026): Bibloh Abdul Rauf's failed COD had its
                              refund requested (cod_refund_requested, 'Refund Requested.' in
                              the notes) yet showed no pill, while Susan McKay's did. The pill
                              was tied to the row's KIND (a driver-requested row), not to the
                              delivery's own state. It now reads the shared isCodRefundRequested
                              for every row; which button action runs is still decided by the
                              row kind. */}
                          {(d._refundRequested || isCodRefundRequested(d)) ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-red-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                              <AlertTriangle className="h-2.5 w-2.5" />
                              Refund requested
                            </span>
                          ) : null}
                          {d.tracking_number ? (
                            <span className="text-[11px] text-slate-500 dark:text-slate-400">TR# {d.tracking_number}</span>
                          ) : null}
                          {(() => {
                            const st = storeOf(d);
                            if (!st) return null;
                            const label = st.abbreviation || st.name || '';
                            return (
                              <span
                                className="inline-flex max-w-[120px] items-center gap-1 truncate rounded-full px-1.5 py-0.5 text-[10px] font-semibold text-white sm:max-w-[140px]"
                                style={{ background: st.color || '#64748b' }}
                                title={st.name || label}
                              >
                                <Store className="h-2.5 w-2.5 shrink-0" />
                                <span className="truncate">{label}</span>
                              </span>
                            );
                          })()}
                        </div>
                      </div>
                      {/* OWNER REQUEST (Dec 19 2026): "move the Refunded button to this
                          blank area centered both horizontally and vertically on all 3
                          rows." The gap between the name block and the amount column is
                          its own flex-1 slot; self-stretch gives it the full height of
                          the three rows and the centring puts the button in the middle
                          of that space on both axes. App Owner only. */}
                      <div className="order-last col-span-2 flex min-w-0 flex-wrap items-center justify-center gap-2 sm:order-none sm:col-span-1 sm:flex-1 sm:self-stretch sm:px-1">
                        {/* OWNER REQUEST (Dec 29 2026): a Retry button beside Refunded —
                            "which will remove the refund request and add that delivery back
                            in again as a pending delivery for that store for the current
                            date." Everyone who can see this panel can use it: the store is
                            the one re-sending the order. */}
                        <Button
                          type="button"
                          size="sm"
                          onClick={(e) => {e.stopPropagation();retryRefund(d);}}
                          disabled={retryingId === String(d.id)}
                          title="Remove the refund request and add this delivery back as a pending delivery for today"
                          className="h-9 w-full px-4 text-xs font-semibold bg-sky-600 text-white hover:bg-sky-700 disabled:opacity-60 sm:h-8 sm:w-auto">
                          {retryingId === String(d.id) ? 'Retrying…' : 'Retry'}
                        </Button>
                        {canMarkRefunded &&
                        <Button
                          type="button"
                          size="sm"
                          onClick={(e) => {e.stopPropagation();markRefunded(d);}}
                          disabled={markingId === String(d.id)}
                          title="Mark this COD Refunded and clear it from the refund list"
                          className="h-9 w-full px-4 text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-60 sm:h-8 sm:w-auto">
                          {markingId === String(d.id) ? 'Marking…' : 'Refunded'}
                        </Button>
                        }
                      </div>
                      <div className="min-w-0 text-right sm:shrink-0">
                        <div className="font-bold text-red-600">${amount.toFixed(2)}</div>
                        <div className="text-[11px] leading-tight text-slate-500">COD to refund</div>
                        {(() => {
                          const dn = driverOf(d);
                          const bg = dn !== 'Unassigned' ? generateDriverColor(dn) : '#94a3b8';
                          return (
                            <div className="mt-1 inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium" style={{ background: bg, color: getContrastColor(bg) }}>
                              <User className="w-3 h-3 shrink-0" />
                              <span className="truncate">{dn}</span>
                            </div>
                          );
                        })()}
                      </div>
                    </div>
                    {(() => {
                      // OWNER RULE (Nov 29 2026): keep the driver's carriage
                      // returns as separate lines, never joined with a dot.
                      const cleanNotes = String(d.delivery_notes || '')
                        .split(/\r?\n/)
                        .map((line) => line.replace(/\[(Retried|Returned|Redelivery)\]\s*\[[^\]]*\]/gi, '').trim())
                        .filter(Boolean)
                        .join('\n');
                      if (!cleanNotes) return null;
                      return (
                        <div className="rounded bg-slate-50 dark:bg-slate-800/60 px-2 py-1">
                          <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">Delivery notes</div>
                          <div className="text-xs text-body break-words whitespace-pre-line">{cleanNotes}</div>
                        </div>
                      );
                    })()}
                    {/* OWNER REQUEST (Dec 14 2026): "place the Receipt and Rx
                        barcodes side by side in 2 horizontal scrolling cards.
                        Receipts on left and Rx on right." Each side is its own
                        card with a header and a single-row strip that scrolls
                        sideways, so a stop with several scans never pushes the
                        panel taller. Rx barcodes encode only the first 8 digits
                        (BarcodeThumb isRx) because the raw label is a 36-digit
                        wall of bars; the printed code underneath is the same 8
                        digits. Receipts encode their FULL value and no longer
                        print it. OWNER REQUEST (Dec 15 2026): each card shows
                        two barcodes at once on wider screens and one on a
                        phone, every tile exactly half the card's width, the
                        strip scrolling for the rest. */}
                    <div className="grid grid-cols-2 gap-2 items-stretch">
                      {/* Receipts — left */}
                      <div className="flex h-full min-w-0 flex-col rounded border border-slate-200 dark:border-slate-700 p-1.5">
                        <div className="flex items-center gap-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1"><Receipt className="w-3 h-3" /> Receipt barcodes</div>
                        {receipt.length > 0 ? (
                          <div className="flex gap-2 overflow-x-auto pb-1">
                            {receipt.map((v, i) => (
                              <button
                                key={`rc-${i}`}
                                type="button"
                                onClick={() => setZoom({ value: v, isRx: false, label: String(v) })}
                                className="shrink-0 basis-full cursor-zoom-in rounded border border-slate-200 dark:border-slate-700 bg-white p-1 transition hover:border-blue-400 hover:shadow sm:basis-[calc(50%-0.25rem)]"
                                title="Tap to enlarge for scanning"
                              >
                                <BarcodeThumb value={v} height={48} barWidth={1.6} fit className="h-12 w-full" />
                              </button>
                            ))}
                          </div>
                        ) : (
                          <div className="flex-1 text-[11px] italic leading-tight text-slate-400">No receipt barcode scanned on this delivery.</div>
                        )}
                      </div>
                      {/* Rx — right */}
                      <div className="flex h-full min-w-0 flex-col rounded border border-slate-200 dark:border-slate-700 p-1.5">
                        <div className="flex items-center gap-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1"><Pill className="w-3 h-3" /> Rx barcodes</div>
                        {rx.length > 0 ? (
                          <div className="flex gap-2 overflow-x-auto pb-1">
                            {rx.map((v, i) => (
                              <button
                                key={`rx-${i}`}
                                type="button"
                                onClick={() => setZoom({ value: v, isRx: true, label: String(v).slice(0, 8) })}
                                className="shrink-0 basis-full cursor-zoom-in rounded border border-slate-200 dark:border-slate-700 bg-white p-1 transition hover:border-blue-400 hover:shadow sm:basis-[calc(50%-0.25rem)]"
                                title="Tap to enlarge for scanning"
                              >
                                <BarcodeThumb value={v} height={48} isRx barWidth={2} fit className="h-12 w-full" />
                                <div className="mt-0.5 whitespace-nowrap text-center font-mono text-[10px] leading-tight text-slate-600">{String(v).slice(0, 8)}</div>
                              </button>
                            ))}
                          </div>
                        ) : (
                          <div className="flex-1 text-[11px] italic leading-tight text-slate-400">No Rx barcode scanned on this delivery.</div>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* OWNER REQUEST (Dec 14 2026): tapping a barcode opens it centred on the
          screen, as wide as the viewport allows and drawn with `fit`, so the
          bars scale up instead of being clipped. The value sits underneath in
          large monospace type so it can also be keyed in by hand. Tap anywhere
          (or Escape) to close. */}
      {zoom && ReactDOM.createPortal(
        <div
          className="fixed flex flex-col items-center justify-center p-3"
          style={mapRect
            ? { left: mapRect.left, top: mapRect.top, width: mapRect.width, height: mapRect.height, background: 'rgba(0,0,0,0.9)', zIndex: 1000001 }
            : { inset: 0, background: 'rgba(0,0,0,0.9)', zIndex: 1000001 }}
          role="dialog"
          aria-modal="true"
          aria-label="Enlarged barcode"
          onClick={() => setZoom(null)}
        >
          {/* OWNER REPORT (Dec 14 2026): "the enlarged barcodes are too big to
              scan." Stretching the bars across the whole overlay pushed the
              module width past what a scanner wants, so the barcode now draws
              at its natural size — 2px bars for the 8-digit Rx, 1.6px for a
              receipt — and the card hugs it instead of scaling it up. Anything
              wider than the phone scrolls rather than clipping. */}
          <div className="max-w-[94vw] rounded-xl bg-white p-3 shadow-2xl">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                {zoom.isRx ? 'Rx barcode' : 'Receipt barcode'}
              </div>
              <Button variant="ghost" size="sm" onClick={() => setZoom(null)}><X className="w-4 h-4" /></Button>
            </div>
            <div className="overflow-x-auto">
              <BarcodeThumb
                value={zoom.value}
                height={90}
                barWidth={zoom.isRx ? 2 : 1.6}
                isRx={zoom.isRx}
                className="mx-auto block h-[90px]"
              />
            </div>
            <div className="mt-2 break-all text-center font-mono text-sm font-semibold tracking-wide text-slate-800">
              {zoom.label}
            </div>
          </div>
          <div className="mt-3 text-[11px] text-white/70">Tap anywhere to close</div>
        </div>,
        document.body
      )}
    </>
  );
}
