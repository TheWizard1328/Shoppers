import React from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Package, Info, Loader2, Plus, Bike, Car, Footprints, Eye } from "lucide-react";
import { useWinterModeEnabled, displayTravelMode } from "@/components/utils/travelModeDisplay";
import { format, parseISO } from "date-fns";
import { formatPhoneNumber } from "../utils/phoneFormatter";
import HelpTooltip, { HELP_CONTENT } from "./HelpTooltip";
import SpecialSymbolsBadges from "../utils/SpecialSymbolsBadges";
import StopCardCODCollection from "./StopCardCODCollection";
import CodCardSpendBadge from "@/components/square/CodCardSpendBadge";
import { isRefundType } from "../utils/codPaymentTypes";
import { useIsDeliveryPatientWatching } from "../utils/portalWatchers";
import { useAppData } from "../utils/AppDataContext";
import { useDevice } from "../utils/DeviceContext";
import { isCurrentDevicePrimary } from "../utils/deviceManager";
import { MessageSquare } from "lucide-react";

export function StopCardPhoneRow({ isPickup, finalDisplayPhone, alternateDisplayPhone, patient = null, patientName = '' }) {
  // SMS handoff (owner spec Nov 10 2026): only a PRIMARY mobile device offers it.
  // A primary device is the driver's own phone or tablet, which is the device
  // that actually has a texting app; the PC and any secondary device never show
  // the button. Body is prefilled with "Hello <first name>," plus a newline.
  const device = useDevice();
  const canText = !!device?.isMobile && isCurrentDevicePrimary();
  const firstName = String(patient?.full_name || patientName || '').trim().split(/\s+/)[0] || '';
  const openSms = (phone) => {
    const digits = String(phone || '').replace(/[^0-9+]/g, '');
    if (!digits) return;
    const body = encodeURIComponent(`Hello ${firstName},\n`);
    window.location.href = `sms:${digits}?body=${body}`;
  };
  const TextBtn = ({ phone }) => (
    <button
      type="button"
      title={`Text this patient at ${formatPhoneNumber(phone)}`}
      onClick={(e) => { e.stopPropagation(); openSms(phone); }}
      aria-label="Text this patient"
      style={{ width: 30, height: 16, minWidth: 30, minHeight: 16, maxHeight: 16, borderRadius: 9999, flexShrink: 0, padding: 0 }}
      className="inline-flex items-center justify-center bg-emerald-500 hover:bg-emerald-600 text-white leading-none"
    >
      <MessageSquare style={{ width: 10, height: 10 }} />
    </button>
  );
  if (isPickup || !finalDisplayPhone && !alternateDisplayPhone) return null;

  return (
    <div className="flex items-center gap-2 text-lg flex-wrap text-label">
      {finalDisplayPhone && <span className="font-medium">{formatPhoneNumber(finalDisplayPhone)}</span>}
      {canText && finalDisplayPhone && patient?.sms_primary === true && <TextBtn phone={finalDisplayPhone} />}
      {finalDisplayPhone && alternateDisplayPhone && <span>•</span>}
      {alternateDisplayPhone && (
        <a
          href={`tel:${String(alternateDisplayPhone).replace(/[^0-9+]/g, '')}`}
          className="font-medium text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 no-underline"
          onClick={(e) => e.stopPropagation()}
        >
          {formatPhoneNumber(alternateDisplayPhone)}
        </a>
      )}
      {canText && alternateDisplayPhone && patient?.sms_secondary === true && <TextBtn phone={alternateDisplayPhone} />}
    </div>);

}

export function StopCardCodSection(props) {
  const {
    hasCODRequired,
    isPickup,
    codTotalRequired,
    currentUser,
    userHasRole,
    isStrippedForDriver,
    codPayments,
    setCodPayments,
    showCODCollection,
    setShowCODCollection,
    codTotalCollected,
    isFinishedDelivery,
    onCODUpdate,
    delivery,
    allDeliveries,
    FINISHED_STATUSES,
    forceRefreshDriverDeliveries,
    isCompleting,
    setIsCompleting,
    onSelectionChange,
    onClick,
    isCODComplete,
    codFooterSwapActive
  } = props;

  if (!hasCODRequired || isPickup) return null;

  // ── REFUND REQUESTED (owner request Dec 18 2026) ──────────────────────────
  // "when I select the Refund option, it should just change the COD Collected:
  // [Type]: [Amount] To 'Refund Requested for: [Amount]' with a red background".
  // The Refund collection type is stored as an ordinary cod_payments row, so the
  // stop card simply reads it back: the green COD Collected bar becomes a red
  // "Refund Requested for: $X" bar. Nothing else runs — no refund stamping, no
  // catalog change, no money moved.
  const refundPayments = codPayments.filter((p) => isRefundType(p?.type));
  const isRefundRequested = refundPayments.length > 0;
  const refundRequestedAmount = refundPayments.reduce((sm, p) => sm + (Number(p?.amount) || 0), 0);

  return (
    <>
      <div className="flex items-center justify-between rounded-md px-2" style={{ background: '#e5e7eb', borderWidth: '1px', borderColor: '#d1d5db' }}>
        {/* ── SQUARE CARD BADGE, BESIDE THE AMOUNT (owner request Dec 24 2026) ──
            "Move the badge over next to the cod amount keeping the collect all
            the way to the right". So the amount and its pill share the left
            group and justify-between still pushes Collect/Edit to the far edge.
            Green = Card Spend, red = Not Tapped, and it only appears when the
            stop actually carries a COD amount to swipe (the section already
            returns null without one). Tapping writes the stop through
            updateDeliveryLocal (offline-first) and the shared Square marks row,
            so Square Balances agrees. */}
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-lg font-semibold" style={{ color: '#374151' }}>
            COD Required: ${codTotalRequired.toFixed(2)}
          </span>
          {codPayments.length === 0 &&
          <CodCardSpendBadge
            delivery={delivery}
            disabled={isCompleting}
            readOnly={!((userHasRole(currentUser, 'driver') || userHasRole(currentUser, 'admin')) && !isStrippedForDriver)}
            currentUserId={currentUser?.id ?? null}
          />
          }
        </div>
        {(userHasRole(currentUser, 'driver') && !isStrippedForDriver || userHasRole(currentUser, 'admin') && !isStrippedForDriver) &&
        <Button
          size="sm"
          variant="ghost"
          className="h-6 text-sm hover:bg-gray-300"
          style={{ color: '#4b5563' }}
          onClick={(e) => {
            e.stopPropagation();
            setShowCODCollection(!showCODCollection);
            if (!showCODCollection && codPayments.length === 0) {
              setCodPayments([{ type: 'Debit', amount: Math.max(0, codTotalRequired - codTotalCollected) }]);
            }
          }}>
            {codPayments.length > 0 ? 'Edit' : 'Collect'}
          </Button>
        }
      </div>

      {codPayments.length > 0 &&
      <div className="flex items-center justify-between rounded-md px-2" style={{ background: isRefundRequested ? '#dc2626' : '#10b981', borderWidth: '1px', borderColor: isRefundRequested ? '#b91c1c' : '#059669' }}>
          <span className="text-lg font-semibold" style={{ color: '#ffffff' }}>
            {isRefundRequested ?
          <span>Refund Requested for: ${refundRequestedAmount.toFixed(2)}</span> :
          <span>
                COD Collected:{' '}
                {codPayments.map((payment, index) =>
            <span key={index}>
                  {payment.type}: ${payment.amount.toFixed(2)}
                  {index < codPayments.length - 1 && ', '}
                </span>
            )}
              </span>
          }
          </span>
          {(!isStrippedForDriver && !isFinishedDelivery && userHasRole(currentUser, 'driver') || isFinishedDelivery && userHasRole(currentUser, 'admin')) &&
        <Button
          size="sm"
          variant="ghost"
          className={`h-6 text-sm ${isRefundRequested ? 'hover:bg-red-700' : 'hover:bg-emerald-700'}`}
          style={{ color: '#ffffff' }}
          onClick={(e) => {
            e.stopPropagation();
            setShowCODCollection(!showCODCollection);
          }}>
              Edit
            </Button>
        }
        {/* the same pill sits on the collected bar, right where the owner
            circled it, so the amount and its card treatment read together */}
        <CodCardSpendBadge
          delivery={delivery}
          disabled={isCompleting}
          readOnly={!((userHasRole(currentUser, 'driver') || userHasRole(currentUser, 'admin')) && !isStrippedForDriver)}
          currentUserId={currentUser?.id ?? null}
          className="ml-1"
          variant="onBar"
        />
        </div>
      }

      <StopCardCODCollection
        delivery={delivery}
        codPayments={codPayments}
        setCodPayments={setCodPayments}
        showCODCollection={showCODCollection}
        setShowCODCollection={setShowCODCollection}
        codTotalRequired={codTotalRequired}
        codTotalCollected={codTotalCollected}
        isCODComplete={isCODComplete}
        isFinishedDelivery={isFinishedDelivery}
        isStrippedForDriver={isStrippedForDriver}
        currentUser={currentUser}
        onCODUpdate={onCODUpdate}
        allDeliveries={allDeliveries}
        FINISHED_STATUSES={FINISHED_STATUSES}
        forceRefreshDriverDeliveries={forceRefreshDriverDeliveries}
        isCompleting={isCompleting}
        setIsCompleting={setIsCompleting}
        onSelectionChange={onSelectionChange}
        onClick={onClick}
        hideSaveButtonForFooterSwap={codFooterSwapActive} />
      
    </>);

}

/**
 * Per-stop travel mode toggle (Sep 4 2026).
 * Shows THIS delivery's leg mode (delivery.transport_mode) — not the driver's
 * app-wide preferred_travel_mode — and toggles it between driving/cycling.
 * Optimistic flip; the real write + leg re-optimization happen in the
 * onStopTravelModeToggle handler (handleQuickTravelModeChange).
 */
function StopTravelModeToggle({ mode, onToggle, disabled = false }) {
  const [optimisticMode, setOptimisticMode] = React.useState(null);
  const effectiveMode = optimisticMode || mode || 'driving';
  const isCycling = String(effectiveMode).toLowerCase() === 'cycling';
  // OWNER REQUEST (Dec 2 2026): winter mode shows a walking man for cycling.
  const winterOn = useWinterModeEnabled();
  const shownMode = displayTravelMode(effectiveMode, winterOn);
  const Icon = shownMode === 'pedestrian' ? Footprints : shownMode === 'cycling' ? Bike : Car;
  const label = shownMode === 'pedestrian' ? 'Walking' : shownMode === 'cycling' ? 'Cycling' : 'Driving';

  React.useEffect(() => { setOptimisticMode(null); }, [mode]);

  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() => {
        if (disabled || !onToggle) return;
        const next = isCycling ? 'driving' : 'cycling';
        setOptimisticMode(next);
        onToggle(next);
      }}
      disabled={disabled}
      className="h-8 w-8 p-0 flex-shrink-0 text-body bg-surface"
      style={{ borderColor: 'var(--border-slate-300)' }}
      title={label + (disabled ? ' (locked)' : ' — tap to switch ' + (isCycling ? 'driving' : 'cycling'))}
    >
      <Icon className="w-3.5 h-3.5" />
    </Button>
  );
}

export function StopCardPatientInfoSection({ isStrippedForDriver, isFinishedDelivery, isPickup, isPastDate, patient, delivery, currentUser, appUsers = [], stopTravelMode, onStopTravelModeToggle, stopTravelModeDisabled = false }) {
  if (isStrippedForDriver || isPickup || !patient) return null;

  if (isFinishedDelivery && !isPastDate && patient.notes) {
    return (
      <div className="flex items-start gap-2">
        <Info className="w-4 h-4 text-blue-500 flex-shrink-0 mt-0.5" />
        <div className="flex-1 min-w-0">
          <p className="text-base font-semibold mb-0.5 text-body-2">Patient Notes:</p>
          <div className="text-base rounded px-2 py-1.5 text-label border-surface" style={{ background: 'var(--bg-slate-50)', borderWidth: '1px' }}>
            <p className="whitespace-pre-wrap break-words">{patient.notes}</p>
          </div>
        </div>
      </div>);

  }

  if (!isFinishedDelivery && !isPastDate) {
    return (
      <div className="flex items-start gap-2">
        <Info className="w-4 h-4 text-blue-500 flex-shrink-0 mt-0.5" />
        <div className="flex-1 min-w-0 space-y-1">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <p className="text-base font-semibold mb-0.5 text-body-2">Patient Info:</p>
            <StopTravelModeToggle
              mode={stopTravelMode}
              onToggle={onStopTravelModeToggle}
              disabled={stopTravelModeDisabled} />
            
          </div>
          {(patient.notes || patient.mailbox_ok || patient.call_upon_arrival || patient.dont_ring_bell || patient.back_door || patient.recurring) &&
          <div className="text-base rounded px-2 py-1.5 space-y-1 text-label border-surface" style={{ background: 'var(--bg-slate-50)', borderWidth: '1px' }}>
              {(patient.mailbox_ok || patient.call_upon_arrival || patient.dont_ring_bell || patient.back_door) &&
            <div className="flex flex-wrap gap-1">
                  {patient.mailbox_ok && <Badge variant="outline" className="text-[10px] px-1 py-0 h-4 bg-blue-50 dark:bg-blue-950 border-blue-200 text-blue-700">Mailbox OK</Badge>}
                  {patient.call_upon_arrival && <Badge variant="outline" className="text-[10px] px-1 py-0 h-4 bg-amber-50 dark:bg-amber-950 border-amber-200 text-amber-700">Call on Arrival</Badge>}
                  {patient.dont_ring_bell && <Badge variant="outline" className="text-[10px] px-1 py-0 h-4 bg-red-50 dark:bg-red-950 border-red-200 text-red-700">Don't Ring Bell</Badge>}
                  {patient.back_door && <Badge variant="outline" className="text-[10px] px-1 py-0 h-4 bg-purple-50 border-purple-200 text-purple-700">Back Door</Badge>}
                </div>
            }
              {delivery && (delivery.fridge_item || delivery.oversized || delivery.after_hours_pickup || delivery.no_charge || delivery.signature_needed) &&
            <div className="flex flex-wrap gap-1">
                  {delivery.signature_needed && <Badge variant="outline" className="text-[10px] px-1 py-0 h-4 bg-red-50 dark:bg-red-950 border-red-200 text-red-700">Signature Required</Badge>}
                  {delivery.fridge_item && <Badge variant="outline" className="text-[10px] px-1 py-0 h-4 bg-cyan-50 border-cyan-200 text-cyan-700">Refrigerated</Badge>}
                  {delivery.oversized && <Badge variant="outline" className="text-[10px] px-1 py-0 h-4 bg-orange-50 border-orange-200 text-orange-700">Oversized</Badge>}
                  {delivery.after_hours_pickup && <Badge variant="outline" className="text-[10px] px-1 py-0 h-4 bg-indigo-50 border-indigo-200 text-indigo-700">After Hours</Badge>}
                  {delivery.no_charge && <Badge variant="outline" className="text-[10px] px-1 py-0 h-4 bg-gray-50 dark:bg-slate-800 border-gray-200 dark:border-slate-700 text-gray-700 dark:text-slate-300">No Charge</Badge>}
                </div>
            }
              {patient.recurring &&
            <Badge variant="outline" className="text-[10px] px-1 py-0 h-4 bg-green-50 dark:bg-green-950 border-green-200 text-green-700">
                  {(() => {
                if (patient.recurring_daily) return 'Daily';
                if (patient.recurring_monthly) return 'Monthly';
                if (patient.recurring_bimonthly) return 'Bi-Monthly';
                if (patient.recurring_biweekly) {
                  const days = [];
                  if (patient.recurring_weekly_mon) days.push('Mon');
                  if (patient.recurring_weekly_tue) days.push('Tue');
                  if (patient.recurring_weekly_wed) days.push('Wed');
                  if (patient.recurring_weekly_thu) days.push('Thu');
                  if (patient.recurring_weekly_fri) days.push('Fri');
                  if (patient.recurring_weekly_sat) days.push('Sat');
                  if (patient.recurring_weekly_sun) days.push('Sun');
                  return days.length > 0 ? `Bi-Weekly (${days.join(', ')})` : 'Bi-Weekly';
                }
                if (patient.recurring_weekly_x4) {
                  const dayAbbrevs = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };
                  const day = dayAbbrevs[patient.recurring_weekly_x4_day] || patient.recurring_weekly_x4_day;
                  return day ? `4x Weekly (${day})` : '4x Weekly';
                }
                const days = [];
                if (patient.recurring_weekly_mon) days.push('Mon');
                if (patient.recurring_weekly_tue) days.push('Tue');
                if (patient.recurring_weekly_wed) days.push('Wed');
                if (patient.recurring_weekly_thu) days.push('Thu');
                if (patient.recurring_weekly_fri) days.push('Fri');
                if (patient.recurring_weekly_sat) days.push('Sat');
                if (patient.recurring_weekly_sun) days.push('Sun');
                return days.length > 0 ? `Weekly (${days.join(', ')})` : 'Recurring';
              })()}
                </Badge>
            }
              {patient.notes && <p className="whitespace-pre-wrap break-words">{patient.notes}</p>}
            </div>
          }
        </div>
      </div>);

  }

  return null;
}

// PENDING-LIST EYE (owner spec Nov 3 2026): a patient whose delivery is still
// pending has no stop card yet, so the blue "patient is watching the portal"
// eye never shows for them. Show the SAME eye (same hook, same store scope as
// the stop-card header: admin/owner, the stop's own driver, or a dispatcher of
// that delivery's store) next to their name on the pickup card's pending list.
function PendingPickupWatcherEye({ projectedDelivery, pickupDelivery }) {
  const { appUsers, currentUser } = useAppData();
  const viewerAppUser = React.useMemo(
    () => (appUsers || []).find((u) => u?.user_id === currentUser?.id) || null,
    [appUsers, currentUser?.id]
  );
  // Scope fields fall back to the pickup card the row sits on (same store).
  const scoped = React.useMemo(() => ({
    ...projectedDelivery,
    store_id: projectedDelivery?.store_id || pickupDelivery?.store_id,
    driver_id: projectedDelivery?.driver_id || pickupDelivery?.driver_id,
  }), [projectedDelivery, pickupDelivery?.store_id, pickupDelivery?.driver_id]);
  const watching = useIsDeliveryPatientWatching(scoped, viewerAppUser);
  if (!watching) return null;
  return (
    <Eye
      className="h-4 w-4 text-blue-500 shrink-0 animate-pulse"
      aria-label="Patient is watching the portal"
      title="Patient is watching the portal right now"
    />
  );
}

export function StopCardPendingPickupsSection({ isFinishedDelivery, isPickup, delivery, pendingPickups, canAccessAcceptButtons, isAcceptingAll, handleAcceptAllStops, handleAcceptSingleStop, acceptButtonText, onEdit, patients, store, isAtStoreLocation = false }) {
  if (isFinishedDelivery || !isPickup || (delivery.status !== 'en_route' && delivery.status !== 'in_transit') || !pendingPickups || pendingPickups.length === 0) return null;

  return (
    <div className="pt-1 border-t border-surface">
      <div className="mb-1 flex items-center justify-between">
         <h4 className="text-base font-bold flex items-center gap-2 text-body-2">
          <Package className="w-3.5 h-3.5" />
          Pending Pickup List ({pendingPickups.length})
          <HelpTooltip title={HELP_CONTENT.pendingPickups.title} content={HELP_CONTENT.pendingPickups.content} size="sm" />
        </h4>
         {canAccessAcceptButtons && !isAtStoreLocation &&
        <Button size="sm" variant="default" className="inline-flex items-center gap-2 h-6 px-2 text-xs !text-white bg-emerald-600 hover:bg-emerald-700" disabled={isAcceptingAll} onClick={async (e) => {e.stopPropagation();await handleAcceptAllStops();}}>
             {isAcceptingAll && <Loader2 className="w-3 h-3 mr-1 animate-spin" />}
             {acceptButtonText}
           </Button>
        }
      </div>

      <div className="space-y-0.5 overflow-y-auto custom-scrollbar max-h-[150px]" onWheel={(e) => {
        const el = e.currentTarget;
        if (el.scrollHeight <= el.clientHeight) return;
        if (e.deltaY < 0) {
          if (el.scrollTop > 0) e.stopPropagation();
        } else if (e.deltaY > 0) {
          if (el.scrollTop < el.scrollHeight - el.clientHeight - 1) e.stopPropagation();
        }
      }}>
        {[...pendingPickups].sort((a, b) => {
          const trA = parseInt(a.tracking_number || '999', 10);
          const trB = parseInt(b.tracking_number || '999', 10);
          return trA - trB;
        }).map((projectedDelivery, idx) => {
          if (!projectedDelivery) return null;
          const deliveryId = projectedDelivery.id || `projected-${delivery.id}-${idx}`;
          const projPatient = patients.find((p) => p?.id === projectedDelivery.patient_id || p?.patient_id === projectedDelivery.patient_id);
          // OWNER SPEC (Oct 23 2026): inactive patients get a red border on their pickup-list item
          const projPatientInactive = projPatient?.status === 'inactive';
          return (
            <div key={deliveryId} className={`flex items-center justify-between gap-1 border px-2.5 py-1.0 rounded-md cursor-pointer transition-colors bg-surface ${projPatientInactive ? 'border-red-500 border-2' : 'border-surface'}`} onMouseEnter={(e) => {e.currentTarget.style.background = 'var(--bg-slate-50)';}} onMouseLeave={(e) => {e.currentTarget.style.background = 'var(--bg-white)';}} onClick={(e) => {e.stopPropagation();if (onEdit && projectedDelivery.id) onEdit(projectedDelivery);}}>
              <span className="text-base font-medium truncate flex-1 text-body flex items-center gap-1 min-w-0">
                <span className="truncate">{projPatient?.full_name || projectedDelivery.patient_name || 'Unknown Patient'}</span>
                <PendingPickupWatcherEye projectedDelivery={projectedDelivery} pickupDelivery={delivery} />
              </span>
              <div className="flex items-center gap-1 flex-shrink-0">
                <SpecialSymbolsBadges delivery={projectedDelivery} patient={projPatient} isPickup={false} size="sm" />
                <span className="text-base font-semibold text-label">
                  {(() => {
                    const storeAbbr = store?.abbreviation?.slice(0, 2).toUpperCase() || 'XX';
                    const trackingNum = parseInt(projectedDelivery.tracking_number) || 0;
                    const formattedNum = trackingNum > 99 ? trackingNum.toString().padStart(3, '0') : trackingNum.toString().padStart(2, '0');
                    return `${storeAbbr}${formattedNum}`;
                  })()}
                </span>
                {/* OWNER REQUEST (Dec 20 2026): "fix the dark mode of these add single
                    stop buttons." The per-row + kept its light-mode pastel chip
                    (bg-emerald-100 with an emerald-700 icon) in dark mode, so on the dark
                    card it read as a washed-out pale-green blob with no contrast. Dark
                    now uses the standard shadcn tinted pattern (emerald-900/50 with an
                    emerald-200 icon), which keeps it clearly a secondary action next to
                    the solid Accept All button. */}
                {canAccessAcceptButtons &&
                <Button size="sm" variant="ghost" className="inline-flex min-h-9 min-w-9 items-center justify-center gap-2 whitespace-nowrap font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 hover:text-accent-foreground rounded-md text-xs h-5 w-5 p-0 ml-1 bg-emerald-100 hover:bg-emerald-200 text-emerald-700 dark:bg-emerald-900/50 dark:hover:bg-emerald-800/60 dark:text-emerald-200" disabled={isAcceptingAll || pendingPickups.length <= 1} title={pendingPickups.length <= 1 ? "Only one delivery — use Accept All" : ""} aria-label="Accept this stop" onClick={async (e) => {e.stopPropagation();if (handleAcceptSingleStop && projectedDelivery.id) await handleAcceptSingleStop(projectedDelivery);}}>
                    <Plus className="w-3 h-3" />
                  </Button>
                }
              </div>
            </div>);

        })}
      </div>
    </div>);

}

export function StopCardNotesSection({ lastDeliveryBadgeDate, notesInput, setNotesInput, handleNotesBlur, handleNotesKeyDown, delivery, onNotesUpdate, Textarea, isISP, isISD }) {
  return (
    <div className="space-y-1 mt-2">
      <div className="flex items-center justify-between gap-2">
        <Label className="text-base font-medium flex items-center gap-1 text-body-2">Driver Notes</Label>
        {lastDeliveryBadgeDate &&
        <Badge variant="outline" className="text-[11px] px-2 py-1 h-auto bg-slate-50 dark:bg-slate-800 border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-300 font-semibold whitespace-nowrap">
            LD: {format(parseISO(`${lastDeliveryBadgeDate}T00:00:00`), 'MMM dd, yy')}
          </Badge>
        }
      </div>

      {(
        <Textarea
          value={notesInput}
          onChange={(e) => setNotesInput(e.target.value)}
          onFocus={(e) => {
            e.stopPropagation();
            if (notesInput === 'No driver notes') setNotesInput('');
          }}
          onBlur={handleNotesBlur}
          onKeyDown={handleNotesKeyDown}
          onClick={(e) => e.stopPropagation()}
          placeholder=""
          className="text-base resize-none h-24 bg-surface border-surface" style={{ color: notesInput === 'No driver notes' ? 'var(--text-slate-400)' : 'var(--text-slate-900)', fontStyle: notesInput === 'No driver notes' ? 'italic' : 'normal' }} />
      )}
    </div>);
}