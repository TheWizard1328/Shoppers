/**
 * Pending (authorized, not yet captured) Square swipes per location. Used by the
 * Square Balances page and by the card COD list, so it lives on its own rather
 * than in either one (code scan Dec 19 2026, finding #1).
 */
import { useCallback, useEffect, useState } from 'react';
import { base44 } from '@/api/base44Client';
import { beginSquareSync } from '@/components/utils/squareSyncBus';

function usePendingSwipes(locationIds, enabled) {
  const [byLocation, setByLocation] = useState({});
  const [loading, setLoading] = useState(false);
  const idsKey = (locationIds || []).join(',');
  const load = useCallback(async () => {
    if (!enabled || !idsKey) return;
    setLoading(true);
    const doneSwipes = beginSquareSync('Swipes…');
    try {
      const res = await base44.functions.invoke('squarePendingSwipes', {
        hours: 18,
        location_ids: idsKey.split(',')
      });
      const data = res?.data || res || {};
      setByLocation(data?.by_location || {});
    } catch (e) {
      // A failed probe must never break the balance page.
      console.warn('[PendingSwipes] probe failed:', e?.message || e);
    } finally {
      doneSwipes();
      setLoading(false);
    }
  }, [enabled, idsKey]);
  useEffect(() => {
    if (!enabled || !idsKey) return;
    load();
    const t = setInterval(load, 120000);
    return () => clearInterval(t);
  }, [enabled, idsKey, load]);
  return { byLocation, loading, reload: load };
}

export default usePendingSwipes;
