import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Wallet, ChevronRight } from 'lucide-react';
import { isAppOwner, userHasRole } from '@/components/utils/userRoles';
import {
  TOPUP_EVENT, acknowledgeTopUpRequest, pendingTopUpRequests, readTopUpStore,
} from '@/components/utils/squareTopUpRequests';

/**
 * SquareTopUpBanner — the PERSISTENT top-of-screen banner for dispatcher card
 * top-up requests (owner request, Dec 23 2026).
 *
 * Owner's words: "if the app is open in foregrounded a persistent Banner at the
 * top of the screen appears and doesn't go away until I tap on it and tapping on
 * it takes me to the square balances page."
 *
 * So: no X, no auto-hide, no toast. It polls the shared request store, sits above
 * the app chrome, and the whole bar is the tap target. The tap marks the request
 * acknowledged (which is what stops the reminder pushes too) and lands on
 * /squarebalances?topup=<id>, where the Funds Transfer panel opens prefilled.
 *
 * Only the people the request was actually pushed to (App Owners) see it.
 */
export default function SquareTopUpBanner({ currentUser }) {
  const [requests, setRequests] = useState([]);
  const navigate = useNavigate();

  const canSee = !!currentUser && (isAppOwner(currentUser) || userHasRole(currentUser, 'admin'));
  const myIds = [currentUser?.user_id, currentUser?.id].filter(Boolean).map(String);

  const load = useCallback(async () => {
    if (!canSee) { setRequests([]); return; }
    const { requests: all } = await readTopUpStore();
    const pending = pendingTopUpRequests(all).filter((r) => {
      const targets = (r.notify_user_ids || []).map(String);
      // A request with no recorded targets is still the owner's to handle.
      return targets.length === 0 || targets.some((id) => myIds.includes(id));
    });
    setRequests(pending);
  }, [canSee, myIds.join(',')]);

  useEffect(() => {
    load();
    if (!canSee) return undefined;
    const t = setInterval(load, 30000);
    const onEvent = () => load();
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    window.addEventListener(TOPUP_EVENT, onEvent);
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(t);
      window.removeEventListener(TOPUP_EVENT, onEvent);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load, canSee]);

  if (!canSee || requests.length === 0) return null;

  const req = requests[0];
  const extra = requests.length - 1;
  const who = req.store_name || 'A store';
  const amount = `$${Math.round(Number(req.amount) || 0).toLocaleString()}`;

  const handleTap = async () => {
    const byName = currentUser?.user_name || currentUser?.full_name || 'App Owner';
    // Acknowledge first so the reminder pushes stop even if navigation is slow.
    acknowledgeTopUpRequest(req.id, byName);
    setRequests((prev) => prev.filter((r) => r.id !== req.id));
    navigate(`/squarebalances?topup=${encodeURIComponent(req.id)}`);
  };

  return (
    <div className="fixed inset-x-0 top-0 z-[10050] px-2 pt-[env(safe-area-inset-top)]">
      <button
        type="button"
        onClick={handleTap}
        className="mx-auto flex w-full max-w-3xl items-center gap-2 rounded-b-xl border border-amber-300/70 bg-amber-500 px-3 py-2 text-left shadow-lg transition hover:bg-amber-600 active:scale-[0.995] dark:border-amber-500/40"
        aria-label={`${who} requested a ${amount} Square card top-up. Tap to open Square Balances.`}
      >
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-white/25">
          <Wallet className="h-4 w-4 text-white" />
        </span>
        <span className="min-w-0 flex-1 leading-tight">
          <span className="block truncate text-[13px] font-semibold text-white">
            {who} needs {amount} on their Square card
          </span>
          <span className="block truncate text-[11px] font-medium text-amber-50">
            {extra > 0 ? `+${extra} more request${extra === 1 ? '' : 's'} · ` : ''}
            {req.requested_by_name ? `asked by ${req.requested_by_name} · ` : ''}tap to open Square Balances
          </span>
        </span>
        <ChevronRight className="h-4 w-4 shrink-0 text-white/90" />
      </button>
    </div>
  );
}
