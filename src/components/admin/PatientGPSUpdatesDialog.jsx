import React, { useMemo, useState, useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { base44 } from '@/api/base44Client';
import { useAppData } from '@/components/utils/AppDataContext';
import { offlineDB } from '@/components/utils/offlineDatabase';
import { findMatchingPatients } from './patientGPSMatchUtils';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Loader2, RefreshCw, CheckCircle2, XCircle, MapPin, Users, ChevronDown, ChevronRight, Trash2 } from 'lucide-react';
import PatientGPSMap from './PatientGPSMap';

function LogEntryCard({ log, matchingPatients = [], onAction, stores = [], disabled = false, isSelected = false, onSelect, patients = [] }) {
  const [isProcessing, setIsProcessing] = useState(false);
  const [matchesExpanded, setMatchesExpanded] = useState(false);
  // null = all selected (collapsed state); Set = explicit selection (expanded state)
  const [selectedPatientIds, setSelectedPatientIds] = useState(null);

  // When collapsed, reset to "all selected" mode
  const handleToggleExpanded = (e) => {
    e.stopPropagation();
    const next = !matchesExpanded;
    setMatchesExpanded(next);
    if (!next) setSelectedPatientIds(null); // collapse → all selected
    if (next && selectedPatientIds === null) {
      // expanding for first time → pre-select all
      setSelectedPatientIds(new Set(matchingPatients.map(p => p.id)));
    }
  };

  const togglePatient = (id) => {
    setSelectedPatientIds(prev => {
      const next = new Set(prev || matchingPatients.map(p => p.id));
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  // Patients that will actually be updated
  const effectivePatients = selectedPatientIds === null
    ? matchingPatients
    : matchingPatients.filter(p => selectedPatientIds.has(p.id));

  const rawTs = log.created_date || new Date().toISOString();
  const timestamp = rawTs.endsWith('Z') || rawTs.includes('+') ? rawTs : rawTs + 'Z';

  const handleAction = async (action) => {
    setIsProcessing(true);
    await onAction(log.id, action, effectivePatients);
    setIsProcessing(false);
  };

  return (
    <div
      className={`rounded-lg border shadow-sm overflow-hidden cursor-pointer transition-all ${isSelected ? 'border-blue-500 ring-2 ring-blue-200 bg-blue-50 dark:bg-blue-950' : 'bg-white dark:bg-slate-900 hover:border-slate-300 dark:border-slate-600'}`}
      onClick={() => onSelect(log)}>
      
      <div className="p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <MapPin className="h-3.5 w-3.5 text-blue-500 shrink-0" />
              <span className="font-semibold text-slate-900 dark:text-slate-100 text-sm">{log.patient_name || 'Unknown Patient'}</span>
              <Badge variant="default" className="shrink-0 text-xs py-0">Direct</Badge>
            </div>
            {log.patient_address &&
            <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 pl-5 truncate">
                {(() => {
                // Strip city, province, postal code — keep only street portion (up to 2nd comma)
                const parts = log.patient_address.split(',');
                const street = parts.slice(0, Math.min(2, parts.length)).join(',').trim();
                const patient = patients.find((p) => p.id === log.patient_id);
                const unit = patient?.unit_number;
                return unit ? `${street} — ${unit}` : street;
              })()}
              </div>
            }
          </div>
          {(() => {
            const store = stores.find((s) => s.id === log.store_id);
            if (!store?.abbreviation) return null;
            return (
              <Badge variant="secondary" className="shrink-0 px-2 py-0.5 text-xs font-bold rounded-full" style={{ backgroundColor: store.color || '#10B981', color: 'white' }}>
                {store.abbreviation.slice(0, 2).toUpperCase()}
              </Badge>);

          })()}
        </div>

        <div className="mt-2 text-xs text-slate-500 dark:text-slate-400 grid grid-cols-2 gap-x-2">
          <div><span className="text-slate-600 dark:text-slate-400">By:</span> {log.updated_by_user_name || 'Unknown'}</div>
          <div className="text-xs">
            <span className="text-slate-600 dark:text-slate-400">How:</span>{' '}
            <span className={log.change_source === 'user' ? 'text-emerald-600 dark:text-emerald-400 font-medium' : 'text-amber-600 dark:text-amber-400 font-medium'}>
              {log.change_source || 'not logged'}
            </span>
            {log.change_action ? ` / ${log.change_action}` : ''}
            {log.distance_m ? ` \u00b7 moved ${Math.round(log.distance_m)}m` : ''}
          </div>
          {log.device_identifier && <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">Device: {log.device_identifier}</div>}
          <div>{new Date(timestamp).toLocaleString('en-CA', { timeZone: 'America/Edmonton', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })}</div>
        </div>
      </div>

      <div className="border-t bg-slate-50 dark:bg-slate-800">
        <button
          onClick={handleToggleExpanded}
          className="w-full flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-600 dark:text-slate-400 uppercase tracking-wide hover:bg-slate-100 dark:bg-slate-800 dark:hover:bg-slate-700 transition-colors">
          {matchesExpanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          <Users className="h-3 w-3" />
          Same address
          <Badge variant="secondary" className="text-xs ml-1 py-0">{matchingPatients.length}</Badge>
          {matchesExpanded && selectedPatientIds !== null && selectedPatientIds.size < matchingPatients.length &&
            <Badge variant="outline" className="text-xs ml-1 py-0 border-amber-400 text-amber-700">{selectedPatientIds.size} selected</Badge>
          }
        </button>

        {matchesExpanded &&
        <div className="px-3 pb-2" onClick={(e) => e.stopPropagation()}>
            {matchingPatients.length === 0 ?
          <p className="text-xs text-slate-400 dark:text-slate-400 py-1">No other patients found at this address.</p> :
          <>
            <div className="flex items-center justify-between pb-1">
              <span className="text-[10px] text-slate-400 dark:text-slate-400">Check/uncheck to include in update</span>
              <button
                className="text-[10px] text-blue-500 hover:underline"
                onClick={() => {
                  const allIds = new Set(matchingPatients.map(p => p.id));
                  const allSelected = selectedPatientIds !== null && selectedPatientIds.size === matchingPatients.length;
                  setSelectedPatientIds(allSelected ? new Set() : allIds);
                }}>
                {selectedPatientIds !== null && selectedPatientIds.size === matchingPatients.length ? 'Deselect all' : 'Select all'}
              </button>
            </div>
            <ul className="space-y-0.5">
                {matchingPatients.map((p) => {
              const isActive = p.status !== 'inactive';
              const storeAbbr = stores.find((s) => s.id === p.store_id)?.abbreviation;
              const isChecked = selectedPatientIds === null || selectedPatientIds.has(p.id);
              return (
                <li
                  key={p.id}
                  className={`grid items-center gap-x-2 text-xs rounded px-2 py-1 cursor-pointer transition-opacity ${isChecked ? (isActive ? 'bg-green-50 dark:bg-green-950 text-green-900' : 'bg-red-50 dark:bg-red-950 text-red-800') : 'bg-slate-100 dark:bg-slate-800 text-slate-400 dark:text-slate-400 opacity-60'}`}
                  style={{ gridTemplateColumns: '1rem 0.75rem 1fr 2.5rem 2.5rem 3.5rem' }}
                  onClick={() => togglePatient(p.id)}>
                      <Checkbox
                        checked={isChecked}
                        onCheckedChange={() => togglePatient(p.id)}
                        className="h-3 w-3"
                        onClick={(e) => e.stopPropagation()} />
                      <MapPin className={`h-3 w-3 shrink-0 ${isChecked ? (isActive ? 'text-green-500' : 'text-red-400') : 'text-slate-300'}`} />
                      <span className="font-medium truncate">{p.full_name}</span>
                      <span className="text-xs font-mono text-center">{p.unit_number || ''}</span>
                      {storeAbbr ? <Badge variant="secondary" className="text-xs justify-center px-1 py-0">{storeAbbr}</Badge> : <span />}
                      <Badge variant="outline" className={`text-xs justify-center py-0 ${isActive ? 'border-green-300 text-green-700' : 'border-red-300 text-red-600'}`}>
                        {isActive ? 'Active' : 'Inactive'}
                      </Badge>
                    </li>);

            })}
              </ul>
          </>
          }
          </div>
        }
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t px-3 py-2 bg-white dark:bg-slate-900" onClick={(e) => e.stopPropagation()}>
        <p className="flex-1 min-w-0 basis-full md:basis-auto text-xs text-slate-400 dark:text-slate-400">
          {effectivePatients.length > 0 ? `Affects ${effectivePatients.length} patient(s).` : 'No others to update.'}
        </p>
        <Button variant="outline" size="sm" disabled={isProcessing || disabled} onClick={() => handleAction('cancel')} className="shrink-0 text-slate-600 dark:text-slate-400 border-slate-300 dark:border-slate-600 h-7 text-xs px-2">
          {isProcessing ? <Loader2 className="w-3 h-3 animate-spin" /> : <XCircle className="w-3 h-3" />}
          Discard
        </Button>
        <Button size="sm" disabled={isProcessing || disabled} onClick={() => handleAction('accept')} className="shrink-0 bg-green-600 hover:bg-green-700 text-white h-7 text-xs px-2">
          {isProcessing ? <Loader2 className="w-3 h-3 animate-spin" /> : <CheckCircle2 className="w-3 h-3" />}
          Accept{effectivePatients.length > 0 ? ` (${effectivePatients.length})` : ''}
        </Button>
      </div>
    </div>);

}

export default function PatientGPSUpdatesDialog({ open, onOpenChange, stores = [] }) {
  const queryClient = useQueryClient();
  const { applyPatientChangesLocally } = useAppData();
  const [bulkProcessing, setBulkProcessing] = useState(false);
  const [selectedLog, setSelectedLog] = useState(null);
  // OWNER FIX (Dec 2 2026): accepting a log writes its coordinates onto EVERY
  // patient at the same address, so nothing fans out until the person sees the
  // exact names that will move. Holds { kind, logId, names, logCount }.
  const [pendingFanOut, setPendingFanOut] = useState(null);
  // All patients from offline DB — used for matching (broader than the date-filtered in-memory set)
  const [allOfflinePatients, setAllOfflinePatients] = useState([]);

  // Load full patient list on open: IDB rows first (instant), then the
  // authoritative full SERVER list merged on top. The IDB-first boot no longer
  // bulk-seeds the PATIENTS store on every device, so IDB alone can miss
  // same-address neighbours (owner report Oct 23 2026: SAME ADDRESS showed 0
  // for every pending log). The fetched rows are upserted back into IDB so the
  // local store heals over time.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    offlineDB.getAll(offlineDB.STORES.PATIENTS).then((rows) => {
      if (!cancelled) setAllOfflinePatients((rows || []).filter(Boolean));
    });
    base44.entities.Patient.list().then((serverPatients) => {
      if (cancelled || !Array.isArray(serverPatients) || serverPatients.length === 0) return;
      setAllOfflinePatients((prev) => {
        const map = new Map(prev.map((p) => [p.id, p]));
        serverPatients.forEach((p) => { if (p?.id) map.set(p.id, p); });
        return Array.from(map.values());
      });
      offlineDB.bulkSave(offlineDB.STORES.PATIENTS, serverPatients).catch(() => {});
    }).catch((err) => console.warn('[GPS Dialog] full patient fetch failed; matching on IDB only:', err?.message || err));
    return () => { cancelled = true; };
  }, [open]);

  const { data: logs = [], isLoading, isFetching, refetch } = useQuery({
    queryKey: ['patient-gps-logs'],
    queryFn: () => base44.entities.PatientGPSLog.list('-created_date', 200),
    enabled: open,
    initialData: []
  });

  // OWNER FIX (Nov 19 2026): acting on a card must remove it from the list immediately.
  // The backend now purges every log row for that patient, but a refetch can still be in
  // flight, so acted-on ids are also dismissed locally for the life of the dialog.
  const [dismissedLogIds, setDismissedLogIds] = useState(() => new Set());
  const dismissLogIds = (ids) => {
    if (!ids || ids.length === 0) return;
    setDismissedLogIds((prev) => {
      const next = new Set(prev);
      ids.forEach((id) => id && next.add(id));
      return next;
    });
    // Drop them from the query cache too, so the list updates before the refetch lands.
    queryClient.setQueryData(['patient-gps-logs'], (old) => {
      if (!Array.isArray(old)) return old;
      const drop = new Set(ids);
      return old.filter((l) => !drop.has(l?.id));
    });
  };

  const pendingLogs = useMemo(() => {
    const directUpdates = logs.filter((log) => log.is_source_patient);
    const latestMap = new Map();
    for (const log of directUpdates) {
      const existing = latestMap.get(log.patient_id);
      if (!existing || new Date(log.created_date) > new Date(existing.created_date)) {
        latestMap.set(log.patient_id, log);
      }
    }
    const latest = Array.from(latestMap.values());

    // OWNER RULE (Nov 19 2026): the Pending Review list is only for moves that still need a
    // decision, so a card appears ONLY when:
    //   a) the moved patient shares the address with at least one OTHER patient
    //      (findMatchingPatients returns the other patients — the moved one is excluded),
    //      because accepting the move has to carry them along; or
    //   b) the moved patient is alone at that address AND the move was not a normal stamped
    //      user action — i.e. it came from a background process, was unstamped, or was never
    //      logged (no change_source / change_action). Those are the suspect silent writers.
    // A lone patient moved by a logged user gesture has nothing to review, so it is dropped.
    const needsReview = latest.filter((log) => {
      const othersAtAddress = (findMatchingPatients(log, allOfflinePatients) || []).length;
      if (othersAtAddress > 0) return true;
      const source = String(log.change_source || '').toLowerCase();
      const action = String(log.change_action || '').toLowerCase();
      const loggedUserMove = source === 'user' && action !== 'unstamped';
      return !loggedUserMove;
    });

    return needsReview
      .filter((log) => !dismissedLogIds.has(log.id))
      .sort((a, b) => new Date(b.created_date) - new Date(a.created_date));
  }, [logs, allOfflinePatients, dismissedLogIds]);

  // Auto-select first log when list loads
  useEffect(() => {
    if (pendingLogs.length > 0 && !selectedLog) {
      setSelectedLog(pendingLogs[0]);
    } else if (pendingLogs.length === 0) {
      setSelectedLog(null);
    } else if (selectedLog && !pendingLogs.find((l) => l.id === selectedLog.id)) {
      setSelectedLog(pendingLogs[0] || null);
    }
  }, [pendingLogs]);

  // Match against the full offline DB patient list (not the date-filtered in-memory set)
  const matchesMap = useMemo(() => {
    const result = {};
    for (const log of pendingLogs) {
      result[log.id] = findMatchingPatients(log, allOfflinePatients);
    }
    return result;
  }, [pendingLogs, allOfflinePatients]);

  const selectedMatches = selectedLog ? matchesMap[selectedLog.id] || [] : [];

  // 1. Write to offline DB first, 2. update in-memory state, 3. then call backend to sync online DB
  const applyLocalUpdates = async (log, matchingPatients) => {
    const newLat = Math.round(Number(log.new_latitude) * 1e7) / 1e7;
    const newLon = Math.round(Number(log.new_longitude) * 1e7) / 1e7;
    const upserts = matchingPatients.map((p) => ({ ...p, latitude: newLat, longitude: newLon }));
    // Step 1: offline DB
    await Promise.all(upserts.map((p) => offlineDB.save(offlineDB.STORES.PATIENTS, p)));
    // Step 2: in-memory state
    if (upserts.length > 0) applyPatientChangesLocally({ upserts });
    // Step 3: also update the local allOfflinePatients state so subsequent matches reflect new coords
    setAllOfflinePatients((prev) => {
      const map = new Map(prev.map((p) => [p.id, p]));
      upserts.forEach((p) => map.set(p.id, p));
      return Array.from(map.values());
    });
  };

  const handleAction = async (logId, action, matchingPatients = []) => {
    // OWNER FIX (Dec 2 2026): a log with same-address neighbours moves all of
    // them at once. Show exactly who moves and wait for a real decision instead
    // of fanning the coordinates out on the first click.
    if (action === 'accept' && (matchingPatients || []).length > 0) {
      setPendingFanOut({
        kind: 'single',
        logId,
        matches: matchingPatients,
        names: matchingPatients.map((p) => p?.full_name || p?.address || 'Unknown patient'),
        logCount: 1,
      });
      return;
    }
    // Card leaves the list straight away, whatever the backend round trip does.
    dismissLogIds([logId]);
    if (action === 'accept') {
      const log = pendingLogs.find((l) => l.id === logId);
      // Offline DB + in-memory first
      if (log) await applyLocalUpdates(log, matchingPatients);
    }
    // Then sync to online DB
    try {
      await base44.functions.invoke('updateMatchingPatientGPS', { action, logId });
      queryClient.invalidateQueries({ queryKey: ['patient-gps-logs'] });
    } catch (err) {
      console.error(`[GPS Dialog] ${action} failed:`, err.message);
      alert(`Failed to ${action} GPS update: ${err.message}`);
    }
  };

  const handleDiscardAll = async () => {
    setBulkProcessing(true);
    dismissLogIds(pendingLogs.map((l) => l.id));
    for (const log of pendingLogs) {
      await base44.functions.invoke('updateMatchingPatientGPS', { action: 'cancel', logId: log.id }).catch(() => {});
    }
    queryClient.invalidateQueries({ queryKey: ['patient-gps-logs'] });
    setBulkProcessing(false);
  };

  const runAcceptAll = async () => {
    setBulkProcessing(true);
    dismissLogIds(pendingLogs.map((l) => l.id));
    // Step 1 & 2: Update offline DB + in-memory for all logs first
    await Promise.all(
      pendingLogs.map((log) => applyLocalUpdates(log, matchesMap[log.id] || []))
    );
    // Step 3: Sync all to online DB
    for (const log of pendingLogs) {
      await base44.functions.invoke('updateMatchingPatientGPS', { action: 'accept', logId: log.id }).catch(() => {});
    }
    queryClient.invalidateQueries({ queryKey: ['patient-gps-logs'] });
    setBulkProcessing(false);
  };

  // Accept All fans every pending log out to its address neighbours at once.
  // Ask first, and name how many patients actually move.
  const handleAcceptAll = () => {
    const affected = pendingLogs.reduce((total, log) => total + 1 + ((matchesMap[log.id] || []).length), 0);
    const movingLogs = pendingLogs.filter((log) => (matchesMap[log.id] || []).length > 0).length;
    setPendingFanOut({
      kind: 'all',
      logId: null,
      matches: [],
      names: [],
      logCount: pendingLogs.length,
      affected,
      movingLogs,
    });
  };

  const confirmFanOut = async () => {
    const pending = pendingFanOut;
    setPendingFanOut(null);
    if (!pending) return;
    if (pending.kind === 'all') {
      await runAcceptAll();
      return;
    }
    dismissLogIds([pending.logId]);
    const log = pendingLogs.find((l) => l.id === pending.logId);
    if (log) await applyLocalUpdates(log, pending.matches);
    try {
      await base44.functions.invoke('updateMatchingPatientGPS', { action: 'accept', logId: pending.logId });
      queryClient.invalidateQueries({ queryKey: ['patient-gps-logs'] });
    } catch (err) {
      console.error('[GPS Dialog] accept failed:', err.message);
      alert(`Failed to accept GPS update: ${err.message}`);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[95vw] w-[95vw] flex flex-col px-4 py-4" style={{ maxHeight: '92vh', height: '92vh' }}>
        {/* Header */}
        <DialogHeader className="pr-8 shrink-0">
          <DialogTitle>GPS Updates — Pending Review</DialogTitle>
          <DialogDescription>
            Only moves that affect other patients at the same address, or that were made by a
            background process / went unstamped / were never logged, appear here.
          </DialogDescription>
        </DialogHeader>

        {/* Body: stacked on portrait phones (owner report Oct 19 2026 — the
            old fixed 380px left column + side map overflowed a ~390px phone
            viewport, clipping the card action buttons and pushing Accept
            All off-screen). md+ keeps the side-by-side split. */}
        <div className="flex flex-1 min-h-0 flex-col md:flex-row gap-4 py-3">
          {/* Left: Patient Cards */}
          <div className="w-full md:w-[380px] shrink-0 flex flex-col min-h-[45%] md:min-h-0">
            {isLoading ?
            <div className="flex items-center justify-center py-10 text-slate-500 dark:text-slate-400">
                <Loader2 className="mr-2 h-5 w-5 animate-spin" />
                Loading GPS updates...
              </div> :
            pendingLogs.length === 0 ?
            <div className="rounded-lg border border-dashed p-6 text-center text-sm text-slate-500 dark:text-slate-400">
                No pending GPS updates to review.
              </div> :

            <div className="flex-1 overflow-y-auto pr-1 space-y-2">
                <div className="text-xs text-slate-500 dark:text-slate-400 mb-1">{pendingLogs.length} pending update{pendingLogs.length !== 1 ? 's' : ''} — click to view on map</div>
                <div className="grid gap-2 grid-cols-1 md:grid-cols-none md:[grid-template-columns:repeat(auto-fill,minmax(340px,1fr))]">
                  {pendingLogs.map((log) =>
                <LogEntryCard
                  key={log.id}
                  log={log}
                  matchingPatients={matchesMap[log.id] || []}
                  onAction={handleAction}
                  stores={stores}
                  disabled={bulkProcessing}
                  isSelected={selectedLog?.id === log.id}
                  onSelect={setSelectedLog}
                  patients={allOfflinePatients} />

                )}
                </div>
              </div>
            }
            {/* Bottom action buttons */}
            <div className="flex items-center gap-2 shrink-0 pt-3 pb-3 md:pr-6 pr-0">
              <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isFetching || bulkProcessing} className="flex-1">
                {isFetching ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                Refresh
              </Button>
              {pendingLogs.length > 1 && <>
                <Button variant="outline" size="sm" disabled={bulkProcessing} onClick={handleDiscardAll} className="flex-1 text-slate-600 dark:text-slate-400 border-slate-300 dark:border-slate-600">
                  {bulkProcessing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                  Discard All
                </Button>
                <Button size="sm" disabled={bulkProcessing} onClick={handleAcceptAll} className="flex-1 bg-green-600 hover:bg-green-700 text-white">
                  {bulkProcessing ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                  Accept All
                </Button>
              </>}
            </div>
          </div>

          {/* Right: Map */}
          <div className="flex-1 min-h-[220px] md:min-h-0 shrink-0 md:shrink rounded-lg overflow-hidden border border-slate-200 dark:border-slate-700 relative">
            <PatientGPSMap
              key={selectedLog?.id || 'empty'}
              log={selectedLog}
              matchingPatients={selectedMatches} />
            
          </div>
        </div>

        <AlertDialog open={!!pendingFanOut} onOpenChange={(next) => { if (!next) setPendingFanOut(null); }}>
          <AlertDialogContent className="max-w-[95vw] sm:max-w-md">
            <AlertDialogHeader>
              <AlertDialogTitle className="flex items-center gap-2">
                <Users className="w-5 h-5 text-amber-500 flex-shrink-0" />
                {pendingFanOut?.kind === 'all' ? 'Accept every pending move?' : 'This moves more than one patient'}
              </AlertDialogTitle>
              <AlertDialogDescription asChild>
                <div className="space-y-2 text-sm">
                  {pendingFanOut?.kind === 'all' ? (
                    <p>
                      {pendingFanOut?.logCount} pending update{pendingFanOut?.logCount === 1 ? '' : 's'} will be applied,
                      writing new coordinates onto {pendingFanOut?.affected} patient record
                      {pendingFanOut?.affected === 1 ? '' : 's'} in total
                      {pendingFanOut?.movingLogs ? ` (${pendingFanOut.movingLogs} of them also carry address neighbours)` : ''}.
                    </p>
                  ) : (
                    <p>
                      Accepting this move writes the same new coordinates onto the patient
                      that moved and every patient at that address:
                    </p>
                  )}
                  {(pendingFanOut?.names || []).length > 0 && (
                    <ul className="list-disc pl-5 space-y-0.5 font-medium">
                      {pendingFanOut.names.slice(0, 8).map((name, i) => (
                        <li key={`${name}-${i}`}>{name}</li>
                      ))}
                      {pendingFanOut.names.length > 8 && (
                        <li>and {pendingFanOut.names.length - 8} more</li>
                      )}
                    </ul>
                  )}
                  <p className="text-amber-600 dark:text-amber-400">
                    Only continue if the new coordinates are correct for this address.
                  </p>
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={(e) => { e.preventDefault(); confirmFanOut(); }}
                className="bg-green-600 hover:bg-green-700 text-white"
              >
                Accept and move them
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>);

}