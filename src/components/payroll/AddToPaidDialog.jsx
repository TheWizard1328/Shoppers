import React, { useEffect, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle } from
"@/components/ui/dialog";
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { formatPayrollAmount } from '@/components/utils/currencyFormat';

/**
 * AddToPaidDialog — OWNER REQUEST (Nov 29 2026).
 *
 * The small + beside the Paid box opens this: it asks for an amount to ADD to
 * what the driver has already received, rather than replacing the total, so a
 * mid-period top-up payment does not require the admin to re-do the math on the
 * existing figure. The new total is shown before confirming.
 */
export default function AddToPaidDialog({ open, onOpenChange, driverName, currentPaid = 0, onConfirm }) {
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setDraft('');
      setSaving(false);
    }
  }, [open]);

  const addAmount = Math.max(0, Number.parseFloat(String(draft).replace(/[^0-9.]/g, '')) || 0);
  const current = Number(currentPaid) || 0;
  const newTotal = Math.round((current + addAmount) * 100) / 100;

  const handleConfirm = async () => {
    if (!addAmount || saving) return;
    setSaving(true);
    try {
      await onConfirm(addAmount);
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="bg-surface border-surface max-w-sm">
        <DialogHeader>
          <DialogTitle className="text-body">Add to Paid</DialogTitle>
          <DialogDescription className="text-label">
            Add an amount to what {driverName || 'this driver'} has already received.
            <br />
            Currently paid: <strong>${formatPayrollAmount(current)}</strong>
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <label className="text-xs font-semibold text-label">Amount to add</label>
          <Input
            autoFocus
            type="text"
            inputMode="decimal"
            value={draft}
            onChange={(e) => setDraft(e.target.value.replace(/[^0-9.]/g, ''))}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleConfirm();
            }}
            placeholder="0.00"
            className="text-right font-semibold" />

          <div className="text-xs text-label text-right">
            New paid total: <strong>${formatPayrollAmount(newTotal)}</strong>
          </div>
        </div>

        <DialogFooter className="gap-2">
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={saving}
            style={{ borderColor: 'var(--border-slate-300)' }}
            className="text-body bg-surface">
            Cancel
          </Button>
          <Button onClick={handleConfirm} disabled={saving || !addAmount} className="bg-emerald-600 hover:bg-emerald-700">
            {saving ? 'Adding...' : 'Add'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>);

}
