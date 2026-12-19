import React, { useEffect, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { X, Plus, Loader2, CheckCircle, Save } from "lucide-react";
import { userHasRole } from '../utils/userRoles';
import { invalidate } from '../utils/dataManager';
import { smartRefreshManager } from '../utils/smartRefreshManager';
import { performSaveAndCompleteCOD } from './stopCardCodSaveComplete';
import { useAppData } from '../utils/AppDataContext';
import { getPendingSquarePosLaunch, verifySquareTender, clearPendingSquarePosLaunch } from '../utils/squareTenderVerify';
import { peekRecordedTender, findUnsavedSelections, VERIFIABLE_TYPES } from '../utils/codTenderPrecheck';
import { toast } from 'sonner';
import { COD_TYPE_OPTIONS, isRefundType } from '../utils/codPaymentTypes';

export default function StopCardCODCollection({
  delivery,
  codPayments,
  setCodPayments,
  showCODCollection,
  setShowCODCollection,
  codTotalRequired,
  codTotalCollected,
  isCODComplete,
  isFinishedDelivery,
  isStrippedForDriver,
  currentUser,
  onCODUpdate,
  allDeliveries,
  FINISHED_STATUSES,
  forceRefreshDriverDeliveries,
  isCompleting,
  setIsCompleting,
  onSelectionChange,
  onClick,
  hideSaveButtonForFooterSwap = false
}) {

  // OWNER DIRECTIVE (Oct 14 2026): retro/off-duty parity — pass AppData context
  // to the shared Save & Complete handler (retro backdating + route-finish off-duty).
  const appDataForCod = useAppData();
  const codAmountInputRefs = useRef([]);
  const codRefreshPauseRef = useRef(false);

  // ── REFUND COLLECTION TYPE (owner request Dec 18 2026) ────────────────────
  // "Add 'Refund' after E-Transfer. This will Set the delivery for a refund and
  // will post the red refund badge to the assigned stores dashboard like it
  // would if the delivery was failed." Refund is a STATE, not a tender, so it
  // is never written into cod_payments (every sum in the app would count it as
  // money collected). Choosing it asks once, then runs the app's ONE refund
  // path — the same refundCodDelivery the Square Balances page uses — so the
  // delivery gets cod_refunded_at / cod_refunded_amount / cod_refunded_tender,
  // the money goes back to the store's Square card, the register item is
  // pulled, and the store's card shows the red Refund badge.
  const [refundConfirm, setRefundConfirm] = useState(null); // { amount, prevType }
  const [refundBusy, setRefundBusy] = useState(false);
  const runRefund = async () => {
    if (!delivery?.id || refundBusy) return;
    setRefundBusy(true);
    try {
      const { refundCodDelivery } = await import('../square/codTenderActions');
      const res = await refundCodDelivery({ deliveryId: delivery.id });
      if (res?.ok) {
        toast.success(res.message || 'COD marked refunded');
        setRefundConfirm(null);
        setShowCODCollection(false);
        try { await forceRefreshDriverDeliveries?.(); } catch (_) {/* noop */}
      } else {
        toast.error(res?.message || 'Could not mark the COD as refunded');
      }
    } catch (e) {
      console.error('[StopCardCODCollection] refund failed:', e);
      toast.error('Could not mark the COD as refunded');
    } finally {
      setRefundBusy(false);
    }
  };

  const handleCODPaymentChange = (index, field, value) => {
    if (field === 'type' && isRefundType(value)) {
      setRefundConfirm({
        amount: Math.max(0, Number(codTotalRequired) > 0 ? Number(codTotalRequired) : Number(codTotalCollected) || 0),
        prevType: codPayments[index]?.type || 'Cash',
      });
      return;
    }
    const newPayments = [...codPayments];
    if (field === 'amount') {
      const cleaned = String(value).replace(/[^\d]/g, '');
      const cents = parseInt(cleaned) || 0;
      newPayments[index] = { ...newPayments[index], [field]: cents / 100 };
    } else if (field === 'type') {
      newPayments[index] = { ...newPayments[index], [field]: value };
      if (newPayments[index].amount === 0) {
        const remainingAmount = codTotalRequired - codTotalCollected;
        newPayments[index].amount = Math.max(0, remainingAmount);
      }
    } else {
      newPayments[index] = { ...newPayments[index], [field]: value };
    }
    setCodPayments(newPayments);
  };

  const handleAddCODPayment = (shouldFocusType = false) => {
    const remainingAmount = codTotalRequired - codTotalCollected;
    const newPayment = { type: 'Cash', amount: Math.max(0, remainingAmount) };
    setCodPayments([...codPayments, newPayment]);

    if (shouldFocusType) {
      setTimeout(() => {
        const lastIndex = codPayments.length;
        const selectTrigger = document.querySelector(`[data-cod-select-index="${lastIndex}"]`);
        if (selectTrigger) selectTrigger.click();
      }, 100);
    } else {
      setTimeout(() => {
        const lastIndex = codPayments.length;
        if (codAmountInputRefs.current[lastIndex]) {
          codAmountInputRefs.current[lastIndex].focus();
          codAmountInputRefs.current[lastIndex].select();
        }
      }, 50);
    }
  };

  const handleRemoveCODPayment = (index) => {
    setCodPayments(codPayments.filter((_, i) => i !== index));
  };

  // ── PRE-SAVE TENDER CHECK (owner spec Nov 5 2026) ─────────────────────────
  // The background heal fixes a mis-typed collection type from the Square
  // ledger, but that can take a minute or two. When the driver comes back to
  // the app with this panel open and a type selected that is not saved yet, we
  // look the recorded tender up NOW (device ledger first, one Square peek
  // second) and flag the mismatch before Save. Read-only — the swap below is a
  // local edit the driver still has to save.
  const [tenderHint, setTenderHint] = useState(null); // { recorded, selected, index }
  const tenderPrecheckBusyRef = useRef(false);
  const runTenderPrecheck = async () => {
    if (!delivery?.id || !showCODCollection || tenderPrecheckBusyRef.current) return;
    const candidate = findUnsavedSelections(codPayments, delivery?.cod_payments)
      .find(({ payment }) => VERIFIABLE_TYPES.includes(payment?.type));
    if (!candidate) { setTenderHint(null); return; }
    tenderPrecheckBusyRef.current = true;
    try {
      const amountCents = Math.round((Number(candidate.payment.amount) || 0) * 100);
      const res = await peekRecordedTender({ deliveryId: delivery.id, amountCents });
      const recorded = res?.tender;
      if (recorded && recorded !== candidate.payment.type) {
        setTenderHint({ recorded, selected: candidate.payment.type, index: candidate.index });
      } else {
        setTenderHint(null);
      }
    } catch (_) {
      setTenderHint(null);
    } finally {
      tenderPrecheckBusyRef.current = false;
    }
  };
  useEffect(() => {
    if (!showCODCollection) { setTenderHint(null); return; }
    const onVisible = () => {
      if (document.visibilityState === 'visible') void runTenderPrecheck();
    };
    void runTenderPrecheck();
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showCODCollection, delivery?.id, JSON.stringify(codPayments), JSON.stringify(delivery?.cod_payments)]);

  // ── AUTO-TENDER FROM THE REAL SQUARE SWIPE (owner spec Oct 9 2026) ────────
  // When the driver comes back from Square POS, ask the backend for the
  // swipe's card type and stamp the matching payment entry: INTERAC → Debit,
  // Visa / Mastercard / any credit brand → Credit. Falls back silently to
  // the manually chosen type when no match is found (pre-existing behaviour).
  const tenderVerifyAttemptedRef = useRef(false);
  const tenderVerifyBusyRef = useRef(false);
  const applySquareTenderResult = (res, pending) => {
    if (!res?.matched || !res?.tender) return false;
    const stamp = { card_brand: res.card_brand, entry_method: res.entry_method };
    setCodPayments((prev) => {
      // Prefer the card entry seeded by the Square button (matches the swipe
      // amount), else any card-typed entry without a brand stamp.
      const amount = (Number(pending?.amountCents) || 0) / 100;
      let idx = prev.findIndex((p) => Math.abs((parseFloat(p?.amount) || 0) - amount) < 0.005
        && (p?.type === 'Debit' || p?.type === 'Credit'));
      if (idx === -1) idx = prev.findIndex((p) => (p?.type === 'Debit' || p?.type === 'Credit') && !p?.card_brand);
      if (idx === -1) return prev;
      const next = [...prev];
      next[idx] = { ...next[idx], type: res.tender, ...stamp };
      return next;
    });
    clearPendingSquarePosLaunch();
    const brand = res.card_brand ? res.card_brand[0] + res.card_brand.slice(1).toLowerCase() : '';
    toast.success(
      res.entry_method === 'KEYED'
        ? `Tender set to ${res.tender} (keyed ${brand})`
        : `Tender set to ${res.tender} (${brand})`,
      { duration: 4000 }
    );
    return true;
  };
  const runTenderVerify = async () => {
    if (tenderVerifyBusyRef.current || !delivery?.id || !showCODCollection) return;
    const pending = getPendingSquarePosLaunch(delivery.id);
    if (!pending) return;
    tenderVerifyBusyRef.current = true;
    try {
      const res = await verifySquareTender(pending, { deliveryId: delivery.id });
      if (res?.matched) {
        applySquareTenderResult(res, pending);
      } else if (!tenderVerifyAttemptedRef.current) {
        // Square may still be finalizing the payment on the very first
        // return — retry once shortly after, then give up (the manual
        // tender stays in place).
        tenderVerifyAttemptedRef.current = true;
        setTimeout(() => { void runTenderVerify(); }, 20000);
      }
    } finally {
      tenderVerifyBusyRef.current = false;
    }
  };
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void runTenderVerify();
    };
    document.addEventListener('visibilitychange', onVisible);
    // Panel open with the POS already done (e.g. driver re-expanded the card)
    void runTenderVerify();
    return () => document.removeEventListener('visibilitychange', onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showCODCollection, delivery?.id]);

  return (
    <AnimatePresence>
      {showCODCollection && codTotalRequired > 0 && !delivery.patient_id === false && !isStrippedForDriver && (userHasRole(currentUser, 'driver') || userHasRole(currentUser, 'admin')) &&
      <motion.div
        initial={{ opacity: 0, height: 0 }}
        animate={{ opacity: 1, height: "auto" }}
        exit={{ opacity: 0, height: 0 }}
        transition={{ duration: 0.2 }}
        className="overflow-visible rounded-md space-y-2 w-full relative z-[10000] px-3"
        style={{ background: 'var(--bg-slate-50)' }}
        onAnimationStart={() => {
          if (!codRefreshPauseRef.current) {
            smartRefreshManager.pause();
            codRefreshPauseRef.current = true;
          }
        }}
        onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center justify-between">
            <span className="text-sm md:text-xs font-semibold text-body-2">Collect COD Payments</span>
            <Button size="sm" variant="ghost" className="h-6 w-6 p-0" onClick={async (e) => {
            if (codRefreshPauseRef.current) {
              smartRefreshManager.resume();
              codRefreshPauseRef.current = false;
            }
            e.stopPropagation();
            setCodPayments([]);
            if (onCODUpdate) {
              try {
                await onCODUpdate(delivery.id, [], true);
              } catch (error) {
                console.error('❌ [COD Clear] Failed:', error);
              }
            }
            setShowCODCollection(false);
          }}>
              <X className="w-3 h-3" />
            </Button>
          </div>

          <div className="space-y-2 max-h-48 overflow-y-visible">
            {codPayments.map((payment, index) =>
          <div key={index} className="flex items-center gap-2 rounded px-1 bg-surface border-surface" style={{ borderWidth: '1px' }}>
                <Select value={payment.type} onValueChange={(value) => handleCODPaymentChange(index, 'type', value)} onOpenChange={(open) => {if (open) setShowCODCollection(true);}}>
                  <SelectTrigger className="h-7 text-sm md:text-xs w-24" onClick={(e) => e.stopPropagation()} data-cod-select-index={index}>
                    <SelectValue placeholder="Type" />
                  </SelectTrigger>
                  <SelectContent position="item-aligned" side="bottom" onClick={(e) => e.stopPropagation()} className="z-[2147483647] relative">
                    {COD_TYPE_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>

                <div className="relative flex-1">
                  <span className="absolute left-2 top-1/2 -translate-y-1/2 text-sm md:text-xs text-soft">$</span>
                  <input
                ref={(el) => codAmountInputRefs.current[index] = el}
                type="text"
                value={payment.amount > 0 ? payment.amount.toFixed(2) : payment.amount === 0 ? '0.00' : ''}
                onChange={(e) => handleCODPaymentChange(index, 'amount', e.target.value)} className="h-10 w-full pl-5 pr-2 text-sm md:text-xs rounded-md text-body bg-surface" style={{ borderWidth: '1px', borderColor: 'var(--border-slate-300)' }}
                placeholder="0.00"
                onClick={(e) => e.stopPropagation()}
                onFocus={(e) => e.target.select()} />
                </div>

                <Button aria-label="Remove COD payment" size="sm" variant="ghost" className="h-7 w-7 p-0 text-red-600 hover:text-red-800" onClick={(e) => {e.stopPropagation();handleRemoveCODPayment(index);}}>
                  <X className="w-3 h-3" />
                </Button>
              </div>
          )}
          </div>

          {tenderHint &&
          <div className="flex items-center justify-between gap-2 rounded px-2 py-1" style={{ background: '#fef3c7', border: '1px solid #fcd34d' }}>
            <span className="text-[11px] md:text-[10px] font-semibold leading-tight" style={{ color: '#92400e' }}>
              Square recorded {tenderHint.recorded}, not {tenderHint.selected}
            </span>
            <Button
              size="sm"
              className="h-6 px-2 text-[11px] md:text-[10px] font-semibold !text-white bg-amber-600 hover:bg-amber-700"
              onClick={(e) => {
                e.stopPropagation();
                handleCODPaymentChange(tenderHint.index, 'type', tenderHint.recorded);
                setTenderHint(null);
              }}>
              Use {tenderHint.recorded}
            </Button>
          </div>
          }

          {refundConfirm &&
          <div className="flex items-center justify-between gap-2 rounded px-2 py-1" style={{ background: '#fee2e2', border: '1px solid #fca5a5' }}>
            <span className="text-[11px] md:text-[10px] font-semibold leading-tight" style={{ color: '#991b1b' }}>
              Refund ${refundConfirm.amount.toFixed(2)}? The delivery is marked Refunded and the money goes back to the store card.
            </span>
            <div className="flex items-center gap-1 shrink-0">
              <Button
                size="sm"
                className="h-6 px-2 text-[11px] md:text-[10px] font-semibold !text-white bg-red-600 hover:bg-red-700"
                disabled={refundBusy}
                onClick={(e) => {e.stopPropagation();void runRefund();}}>
                {refundBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Refund'}
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[11px] md:text-[10px] font-semibold"
                disabled={refundBusy}
                onClick={(e) => {e.stopPropagation();setRefundConfirm(null);}}>
                Cancel
              </Button>
            </div>
          </div>
          }

          <Button size="sm" variant="outline" className="w-full h-7 text-sm md:text-xs" onClick={(e) => {e.stopPropagation();handleAddCODPayment();}}>
            <Plus className="w-3 h-3 mr-1" />
            Add Payment
          </Button>

          <div className="flex items-center justify-between border-surface" style={{ borderTopWidth: '1px' }}>
            <div className="text-sm md:text-xs">
              <span className="text-label">Total: </span>
              <span className="font-bold" style={{ color: isCODComplete ? 'var(--text-emerald-600)' : 'var(--text-amber-600)' }}>
                ${codTotalCollected.toFixed(2)}
              </span>
              <span className="text-label"> / ${codTotalRequired.toFixed(2)}</span>
            </div>

            {/* OWNER DIRECTIVE (Sep 29 2026): while this delivery is the next-delivery
                card (Complete would normally show), the footer swaps in its own
                Save & Complete button in the Complete button's slot and hides
                Complete — hide this in-panel button too, to avoid a duplicate.
                For every other case (e.g. editing COD on an already-completed
                delivery, where no footer Complete button exists to swap with),
                this in-panel button remains the only Save/Save & Complete action. */}
            {!hideSaveButtonForFooterSwap &&
            <Button
            size="sm"
            className="inline-flex items-center justify-center gap-2 whitespace-nowrap font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 text-primary-foreground shadow rounded-md px-3 h-7 text-sm md:text-xs !text-white bg-emerald-600 hover:bg-emerald-700"
            onClick={(e) => {
              e.stopPropagation();
              performSaveAndCompleteCOD({
                delivery,
                codPayments,
                allDeliveries,
                FINISHED_STATUSES,
                onCODUpdate,
                setShowCODCollection,
                setIsCompleting,
                onSelectionChange,
                onClick,
                codRefreshPauseRef,
                patients: appDataForCod?.patients,
                appUsers: appDataForCod?.appUsers,
                currentUser,
                updateDeliveriesLocally: appDataForCod?.updateDeliveriesLocally,
              });
            }}
            disabled={codPayments.length === 0 || isCompleting}>
              {isCompleting ? <Loader2 className="w-3 h-3 mr-1 animate-spin" /> : delivery.status === 'completed' ? <Save className="w-3 h-3 mr-1" /> : <CheckCircle className="w-3 h-3 mr-1" />}
              {delivery.status === 'completed' ? 'Save' : 'Save & Complete'}
            </Button>
            }
          </div>
        </motion.div>
      }
    </AnimatePresence>);

}