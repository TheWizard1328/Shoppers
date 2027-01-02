import { useEffect, useState } from 'react';
import { base44 } from '@/api/base44Client';

/**
 * SQUARE'S OWN ITEM TIMES (owner spec, Jan 2 2027)
 *
 * "Also the time stamps for items on the shadow page should come from the square
 * account item data."
 *
 * The shadow page's card rows are built from the app's delivery records, so their
 * printed time is the moment the APP recorded the collection. Square stamps its
 * own moment on the same money, and on the shadow page Square is the authority,
 * so this hands back delivery_id -> Square's occurred_at for every collected row
 * Square knows about. Only the shadow page asks for it (enabled = shadowMode).
 *
 * Returns a Map. An empty Map means "no Square time known", and the row keeps the
 * app's own stamp, so a missing or failed read can never blank a time.
 */
export default function useSquareItemTimes(enabled, refreshMs = 0) {
  const [times, setTimes] = useState(() => new Map());

  useEffect(() => {
    if (!enabled) return () => {};
    let cancelled = false;

    const load = async () => {
      try {
        // Read the ledger directly instead of reusing the summary's cached loader:
        // that loader keys its window on the config's true-up, and asking it for a
        // different window would write a second cache entry and churn the shared
        // ledger cache the page's own math depends on. This read is shadow-only.
        const since = new Date(Date.now() - 8 * 86400000).toISOString();
        const rows = [];
        for (let page = 0; page < 3; page += 1) {
          const batch = await base44.entities.SquareLedgerEntry.filter(
            { entry_kind: 'collected', occurred_at: { $gte: since } },
            'created_date', 500, page * 500
          );
          if (!Array.isArray(batch) || !batch.length) break;
          rows.push(...batch);
          if (batch.length < 500) break;
        }
        if (cancelled || !rows.length) return;
        const m = new Map();
        for (const r of rows) {
          const id = r?.delivery_id ? String(r.delivery_id) : '';
          const at = r?.occurred_at || '';
          if (!id || !at) continue;
          // Keep the NEWEST Square moment for a delivery that rang more than once.
          const prev = m.get(id);
          if (!prev || new Date(at).getTime() > new Date(prev).getTime()) m.set(id, at);
        }
        setTimes(m);
      } catch { /* keep the last good map */ }
    };

    load();
    const timer = refreshMs > 0 ? setInterval(load, refreshMs) : null;
    return () => { cancelled = true; if (timer) clearInterval(timer); };
  }, [enabled, refreshMs]);

  return times;
}
