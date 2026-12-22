import React, { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { XCircle, Loader2 } from "lucide-react";
import AppBottomSheet from "./AppBottomSheet";
import {
  cancelInterStoreStop,
  interStoreLegLabel,
  interStoreTransferName,
  findInterStorePartner,
} from "./cancelInterStoreStop";

/**
 * Confirm dialog for cancelling an inter-store stop. Used by BOTH surfaces the
 * owner asked for (Dec 22 2026): the stop card's pop-up menu and the InterStore
 * edit form's Status options, so the wording and the behaviour cannot drift.
 *
 * PLACEMENT (owner direction, Dec 22 2026): "On the wider screen devices this
 * cancel dialogues should be centered in the middle of the screen but on
 * narrower mobile devices it's a slide up from the bottom of the screen." That
 * is exactly what AppBottomSheet's centeredOnDesktop gives: the same slide-up
 * sheet the store-pickup Cancel uses on a phone, a centred card on desktop and
 * tablet-landscape, and identical behaviour across every cancel dialog.
 */
export default function InterStoreCancelDialog({
  open,
  onClose,
  delivery,
  currentUser,
  appUsers = [],
  allDeliveries = null,
  onCancelled,
}) {
  const [isCancelling, setIsCancelling] = useState(false);
  const [partnerName, setPartnerName] = useState(null);

  // Look up the paired leg while the dialog is open so the copy can say what
  // else will be cancelled. Cheap: it reads the day from the offline DB.
  useEffect(() => {
    let alive = true;
    if (!open || !delivery) { setPartnerName(null); return () => { alive = false; }; }
    (async () => {
      try {
        const partner = await findInterStorePartner(delivery, allDeliveries);
        if (!alive) return;
        setPartnerName(partner && !['completed', 'failed', 'cancelled'].includes(String(partner.status || ''))
          ? interStoreLegLabel(partner)
          : null);
      } catch (_) { if (alive) setPartnerName(null); }
    })();
    return () => { alive = false; };
  }, [open, delivery, allDeliveries]);

  if (!delivery) return null;

  const leg = interStoreLegLabel(delivery);
  const transfer = interStoreTransferName(delivery);

  const handleConfirm = async () => {
    if (isCancelling) return;
    setIsCancelling(true);
    try {
      const result = await cancelInterStoreStop({
        delivery,
        currentUser,
        appUsers,
        rows: allDeliveries,
      });
      if (result) onCancelled?.(result);
    } finally {
      setIsCancelling(false);
      onClose?.();
    }
  };

  return (
    <AppBottomSheet
      open={open}
      onOpenChange={(v) => { if (!v) onClose?.(); }}
      zIndex={10020}
      className="border-t"
      style={{ borderColor: 'var(--border-slate-300)' }}
      centeredOnDesktop
      desktopMaxWidth="26rem"
    >
      <div className="flex flex-col min-h-0">
        <div className="px-4 pt-4 pb-2 flex-shrink-0">
          <h2 className="flex items-center gap-2 text-red-600 text-body font-semibold">
            <XCircle className="w-5 h-5" />
            Cancel InterStore {leg}?
          </h2>
          <p className="text-label mt-1">{transfer}</p>
        </div>

        <div className="px-4 pb-4 overflow-y-auto min-h-0 flex-1">
          <p className="text-xs text-slate-600 dark:text-slate-400">
            The stop stays on the route marked cancelled, and it still pays as a delivery.
            {partnerName
              ? ` The paired InterStore ${partnerName.toLowerCase()} is cancelled too.`
              : ' No drop off will be created.'}
          </p>
        </div>

        <div className="flex gap-3 px-4 pt-2 pb-3 flex-shrink-0 border-t" style={{ borderColor: 'var(--border-slate-200)' }}>
          <Button variant="outline" className="flex-1 text-body bg-surface" onClick={() => onClose?.()} disabled={isCancelling}>
            Keep
          </Button>
          <Button className="flex-1 bg-red-600 hover:bg-red-700 text-white" onClick={handleConfirm} disabled={isCancelling}>
            {isCancelling
              ? <Loader2 className="w-4 h-4 mr-1 animate-spin" />
              : <XCircle className="w-4 h-4 mr-1" />}
            Cancel {leg}
          </Button>
        </div>
      </div>
    </AppBottomSheet>
  );
}
