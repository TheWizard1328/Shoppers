import React from "react";
import { AlertTriangle } from "lucide-react";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from "@/components/ui/alert-dialog";

/**
 * Confirmation for a long Update GPS move (owner spec Dec 2 2026).
 *
 * A patient marker was being written kilometres away because Update GPS
 * accepted whatever point it could get. The shared updater now refuses to
 * write when either of its two 150 m checks fails, and hands the numbers back
 * here so the driver sees exactly what is about to happen before it happens.
 *
 * Nothing is written until "Update anyway" is pressed; Cancel leaves the
 * patient's coordinates untouched.
 */
const formatKm = (km) => {
  if (!Number.isFinite(km)) return null;
  if (km < 1) return `${Math.round(km * 1000)} m`;
  return `${km.toFixed(2)} km`;
};

export default function GpsMoveConfirmDialog({ open, details, patientName, onCancel, onConfirm, busy = false }) {
  const fromStored = formatKm(details?.moveFromStoredKm);
  const fromDriver = formatKm(details?.moveFromDriverKm);
  const sourceLabel = details?.source === "crosshair" ? "the map crosshair" : "your phone's GPS";

  const lines = [];
  if (fromStored) lines.push(`It moves the marker ${fromStored} from where it is now.`);
  if (fromDriver) lines.push(`The new point is ${fromDriver} from where you are standing.`);

  return (
    <AlertDialog open={!!open} onOpenChange={(next) => { if (!next) onCancel?.(); }}>
      <AlertDialogContent className="bg-surface border-surface max-w-[95vw] sm:max-w-md">
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2 text-body-1">
            <AlertTriangle className="w-5 h-5 text-amber-500 flex-shrink-0" />
            Move this patient's marker?
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2 text-body-2 text-soft">
              <p className="font-medium text-body-1">
                {patientName || "This patient"}
              </p>
              <p>
                This update would use {sourceLabel} and move the marker further than
                usual.
              </p>
              {lines.map((line) => (
                <p key={line}>{line}</p>
              ))}
              <p className="text-amber-600 dark:text-amber-400">
                Only continue if you are standing at this patient's address.
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel
            onClick={onCancel}
            className="bg-slate-800 text-slate-100 border-slate-600 hover:bg-slate-700"
          >
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={(e) => { e.preventDefault(); onConfirm?.(); }}
            disabled={busy}
            className="bg-amber-600 text-white hover:bg-amber-700"
          >
            {busy ? "Updating…" : "Update anyway"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
