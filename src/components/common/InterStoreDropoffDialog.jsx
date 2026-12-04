import React from "react";
import ReactDOM from "react-dom";
import { Button } from "@/components/ui/button";

export default function InterStoreDropoffDialog({ open, delivery, match, onConfirm, onSkip, pickupPatientName, originatingStoreName, realInterStoreLeg }) {
  if (!open) return null;

  return ReactDOM.createPortal(
    <div className="fixed inset-0 flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.6)', zIndex: 999999 }} onClick={onSkip}>
      <div onClick={(e) => e.stopPropagation()} className="bg-white dark:bg-slate-900 rounded-lg shadow-xl p-6 max-w-md w-full mx-4 space-y-4">
        <div>
          <h3 className="text-lg font-semibold">Create InterStore Drop-off?</h3>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            {realInterStoreLeg
              ? 'This was a store-to-store InterStore pickup, so the drop-off is created as a real inter-store leg.'
              : 'This completed stop looks like an InterStore Pickup.'}
          </p>
        </div>

        <div className="rounded-lg bg-slate-50 dark:bg-slate-800 p-3 text-sm space-y-1">
          <div><span className="font-semibold">Pickup patient:</span> {pickupPatientName || '—'}</div>
          <div><span className="font-semibold">Originating store:</span> {originatingStoreName || '—'}</div>
        </div>

        {realInterStoreLeg ? (
          <div className="rounded-lg bg-emerald-50 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-200 p-3 text-sm space-y-1">
            <div><span className="font-semibold">Drop-off:</span> real InterStore leg (ISD)</div>
            <div><span className="font-semibold">Stores:</span> {delivery?._interstore_source_name || 'From store'} to {delivery?._interstore_dest_name || 'To store'}</div>
            <div>Same two store numbers in the id, new timestamp, no patient.</div>
          </div>
        ) : match ? (
          <div className="rounded-lg bg-slate-50 dark:bg-slate-800 p-3 text-sm space-y-1">
            <div><span className="font-semibold">Drop-off:</span> {match.full_name}</div>
            <div><span className="font-semibold">Address:</span> {match.address}</div>
            <div><span className="font-semibold">Drop-off store:</span> {match.store_name || '—'}</div>
          </div>
        ) : (
          <div className="rounded-lg bg-amber-50 dark:bg-amber-950 text-amber-800 p-3 text-sm">
            No matching InterStore Drop-off / ISD patient was found for this pickup yet.
          </div>
        )}

        <div className="flex gap-3">
          <Button variant="outline" className="flex-1" onClick={onSkip}>No</Button>
          <Button className="flex-1" onClick={onConfirm} disabled={!match && !realInterStoreLeg}>Yes, create</Button>
        </div>
      </div>
    </div>,
    document.body
  );
}