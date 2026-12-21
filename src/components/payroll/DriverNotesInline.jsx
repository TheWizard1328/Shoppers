import React, { useState, useEffect } from "react";

export default function DriverNotesInline({
  showAdmin = false,
  canEditAdmin = false,
  canEditDriver = false,
  initialAdminNotes = "",
  initialDriverNotes = "",
  onSaveAdmin,
  onSaveDriver
}) {
  const [adminNotes, setAdminNotes] = useState(initialAdminNotes || "");
  const [driverNotes, setDriverNotes] = useState(initialDriverNotes || "");
  const [savingAdmin, setSavingAdmin] = useState(false);
  const [savingDriver, setSavingDriver] = useState(false);

  // Sync when props change (e.g., live refresh)
  useEffect(() => {setAdminNotes(initialAdminNotes || "");}, [initialAdminNotes]);
  useEffect(() => {setDriverNotes(initialDriverNotes || "");}, [initialDriverNotes]);

  const handleAdminBlur = async () => {
    if (!onSaveAdmin || !canEditAdmin) return;
    setSavingAdmin(true);
    try {await onSaveAdmin(adminNotes);} finally {setSavingAdmin(false);}
  };

  const handleDriverBlur = async () => {
    if (!onSaveDriver || !canEditDriver) return;
    setSavingDriver(true);
    try {await onSaveDriver(driverNotes);} finally {setSavingDriver(false);}
  };

  return (
    <div data-notes-section="true" className="mt-2 flex flex-col gap-2 md:flex-row md:gap-3">
      {showAdmin &&
      <div className="md:flex-1">
          {/* OWNER REQUEST (Dec 20 2026): "when the Admin or drivers notes are being
              updated and saved that 'Saving...' that shows up below the affected Notes
              box should be moved to above the affected notes box in line with the
              Admin/Drivers Notes labels and right aligned." */}
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-300">Admin Notes</div>
            {savingAdmin && <div className="text-[10px] text-slate-500 dark:text-slate-400">Saving...</div>}
          </div>
          <textarea
          value={adminNotes}
          onChange={(e) => setAdminNotes(e.target.value)}
          onBlur={handleAdminBlur}
          disabled={!canEditAdmin} className="w-full min-h-[75px] text-xs p-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 disabled:opacity-60"

          placeholder="Private notes (admins only)" />
        </div>
      }

      <div className="md:flex-1">
        <div className="mb-1 flex items-baseline justify-between gap-2">
          <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-300">Driver Notes</div>
          {savingDriver && <div className="text-[10px] text-slate-500 dark:text-slate-400">Saving...</div>}
        </div>
        <textarea
          value={driverNotes}
          onChange={(e) => setDriverNotes(e.target.value)}
          onBlur={handleDriverBlur}
          disabled={!canEditDriver} className="w-full min-h-[75px] text-xs p-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 disabled:opacity-60"

          placeholder="Visible to driver + admins" />
      </div>
    </div>);

}