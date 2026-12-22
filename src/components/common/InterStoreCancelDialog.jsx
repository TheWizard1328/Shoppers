import React, { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { XCircle, Loader2 } from "lucide-react";
import {
  cancelInterStoreStop,
  interStoreLegLabel,
  interStoreTransferName,
  findInterStorePartner,
} from "./cancelInterStoreStop";

/**
 * Confirm dialog for cancelling an inter-store stop. Used by BOTH surfaces the
 * owner asked for (Dec 22 2026): the stop card's pop-up menu and the InterStore
 * edit form, so the wording and the behaviour can never drift apart.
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
  React.useEffect(() => {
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
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose?.(); }}>
      <DialogContent
        className="max-w-sm mx-auto"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <XCircle className="w-4 h-4 text-red-600" />
            Cancel InterStore {leg}?
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-2 py-1">
          <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">{transfer}</p>
          <p className="text-xs text-slate-600 dark:text-slate-400">
            The stop stays on the route marked cancelled, and it still pays as a delivery.
            {partnerName
              ? ` The paired InterStore ${partnerName.toLowerCase()} is cancelled too.`
              : ' No drop off will be created.'}
          </p>
        </div>

        <DialogFooter className="gap-2">
          <Button variant="outline" className="flex-1" onClick={() => onClose?.()} disabled={isCancelling}>
            Keep
          </Button>
          <Button
            className="flex-1 bg-red-600 hover:bg-red-700 text-white"
            onClick={handleConfirm}
            disabled={isCancelling}
          >
            {isCancelling ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <XCircle className="w-4 h-4 mr-1" />}
            Cancel {leg}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
