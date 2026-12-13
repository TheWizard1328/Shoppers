import { useCallback, useEffect, useRef, useState } from 'react';
import { format } from 'date-fns';
import { KeyRound, Loader2, RefreshCw, ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import { base44 } from '@/api/base44Client';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { isAppOwner } from '@/components/utils/userRoles';

/**
 * OwnerPinResetDialog — the App Owner's actionable queue for patient portal PIN
 * resets (owner spec Dec 2026).
 *
 * Patients request a reset from the public login page; the request is stored in
 * PinResetRequest and the owner is pushed. This dialog re-reads the pending queue
 * on app load, on returning to the foreground and on every realtime change, so a
 * request raised while the app was closed still surfaces immediately.
 *
 * Pressing Reset wipes the patient's stored PIN (the backend also pushes that to
 * the patient's devices), so their next sign-in asks them to create a new one,
 * and closes the request.
 */
export default function OwnerPinResetDialog({ currentUser }) {
  const [requests, setRequests] = useState([]);
  const [dismissed, setDismissed] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const owner = isAppOwner(currentUser);
  const loadRef = useRef(0);

  const load = useCallback(async () => {
    if (!owner) return;
    const seq = ++loadRef.current;
    try {
      const res = await base44.functions.invoke('patientPinReset', { action: 'list' });
      const data = res.data || res;
      if (seq !== loadRef.current) return;
      const next = data?.requests || [];
      setRequests(next);
      // A brand-new request re-opens the dialog even if it was closed earlier.
      if (next.length > 0) setDismissed(false);
    } catch {
      /* the queue re-reads on the next foreground / realtime ping */
    }
  }, [owner]);

  useEffect(() => {
    if (!owner) return;
    load();

    const unsubscribe = base44.entities.PinResetRequest.subscribe(() => load());

    const onForeground = () => {
      if (document.visibilityState === 'visible') load();
    };
    document.addEventListener('visibilitychange', onForeground);
    window.addEventListener('focus', onForeground);
    const interval = setInterval(onForeground, 60 * 1000);

    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', onForeground);
      window.removeEventListener('focus', onForeground);
      clearInterval(interval);
    };
  }, [owner, load]);

  const clearPin = async (request) => {
    setBusyId(request.id);
    try {
      const res = await base44.functions.invoke('patientPinReset', {
        action: 'clear',
        request_id: request.id,
        patient_id: request.patient_id,
      });
      const data = res.data || res;
      if (!data?.ok) {
        toast.error(data?.error || 'Could not reset that PIN.');
        return;
      }
      setRequests((prev) => prev.filter((r) => r.id !== request.id));
      toast.success(`PIN cleared for ${request.patient_name || 'the patient'}. They will create a new PIN on their next sign-in.`);
      window.base44NativeBridge?.haptics?.notification('success');
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not reset that PIN.');
    } finally {
      setBusyId(null);
    }
  };

  if (!owner || requests.length === 0) return null;

  return (
    <Dialog open={!dismissed} onOpenChange={(open) => { if (!open) setDismissed(true); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldAlert className="w-5 h-5 text-amber-500" />
            PIN reset {requests.length > 1 ? `requests (${requests.length})` : 'request'}
          </DialogTitle>
          <DialogDescription>
            These patients asked to reset their portal PIN. Resetting clears their PIN so they choose a new one the next time they sign in.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2 max-h-[50vh] overflow-y-auto">
          {requests.map((request) => (
            <div
              key={request.id}
              className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2.5"
            >
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                  {request.patient_name || 'Patient'}
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                  {[request.phone, request.store_name].filter(Boolean).join(' · ')}
                </p>
                {request.requested_at && (
                  <p className="text-[11px] text-slate-400 dark:text-slate-500">
                    {format(new Date(request.requested_at), 'MMM d, h:mm a')}
                  </p>
                )}
              </div>
              <Button
                size="sm"
                className="shrink-0 bg-amber-500 hover:bg-amber-600 text-slate-950 dark:bg-amber-400 dark:hover:bg-amber-300 dark:text-slate-950"
                onClick={() => clearPin(request)}
                disabled={busyId === request.id}
              >
                {busyId === request.id
                  ? <Loader2 className="w-4 h-4 animate-spin" />
                  : <><KeyRound className="w-4 h-4 mr-1.5" />Reset</>}
              </Button>
            </div>
          ))}
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <Button variant="outline" size="sm" onClick={() => setDismissed(true)}>
            Later
          </Button>
          <Button variant="outline" size="sm" onClick={load}>
            <RefreshCw className="w-4 h-4 mr-1.5" />Refresh
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}