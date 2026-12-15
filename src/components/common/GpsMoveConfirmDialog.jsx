import React from "react";
import { AlertTriangle } from "lucide-react";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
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
 *
 * THEMING (owner request Dec 15 2026): "make sure that this update GPS
 * confirmation panel has proper dark and light mode settings for the buttons
 * and the panel and text." The panel sits in a portal on document.body, so it
 * cannot rely on the page it covers: every surface, text and button colour is
 * now explicit and theme-aware. The panel and body text use the app's semantic
 * tokens (bg-surface / border-surface / text-body / text-soft, which flip with
 * html.dark-theme and html.auto-theme.dark); the Cancel button was a hardcoded
 * slate-800 slab in BOTH themes and is now the app's standard outline button,
 * which themes itself; the amber confirm keeps its identity with a tuned
 * dark-mode pair; and the title/patient name no longer use the undefined
 * `text-body-1` class (it was never declared, so they silently inherited).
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
      <AlertDialogContent className="bg-surface border-surface text-body max-w-[95vw] sm:max-w-md">
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2 text-body">
            <AlertTriangle className="w-5 h-5 text-amber-500 dark:text-amber-400 flex-shrink-0" />
            Move this patient's marker?
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2 text-soft">
              <p className="font-medium text-body">
                {patientName || "This patient"}
              </p>
              <p>
                This update would use {sourceLabel} and move the marker further than
                usual.
              </p>
              {lines.map((line) => (
                <p key={line}>{line}</p>
              ))}
              <p className="font-medium text-amber-600 dark:text-amber-400">
                Only continue if you are standing at this patient's address.
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        {/* OWNER RULE (Dec 15 2026): the two buttons sit side by side with
            Cancel on the left and Update anyway on the right, on a phone as
            well. AlertDialogFooter's own classes are flex-col-reverse below the
            sm breakpoint (stacked, Update on top), and a flex-row override would
            fight it in the same utility layer, so this row is a plain div with
            only the direction it needs. Both buttons share flex-1 so they split
            the panel evenly. */}
        <div className="mt-4 flex flex-row items-center justify-end gap-2">
          {/* The plain outline variant is built entirely from theme tokens
              (border-input / bg-background / hover:bg-accent), so it is correct
              in both themes without overrides. It replaces the hardcoded
              slate-800 slab that read as a heavy black button in light mode and
              a muddy dark-on-dark control in dark mode. */}
          <AlertDialogCancel
            onClick={onCancel}
            disabled={busy}
            className="flex-1"
          >
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={(e) => { e.preventDefault(); onConfirm?.(); }}
            disabled={busy}
            className="flex-1 bg-amber-600 text-white hover:bg-amber-700 dark:bg-amber-500 dark:text-slate-900 dark:hover:bg-amber-400"
          >
            {busy ? "Updating…" : "Update anyway"}
          </AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
