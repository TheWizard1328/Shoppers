import { useEffect, useState } from 'react';
import { base44 } from '@/api/base44Client';

/**
 * THE LIVE SQUARE READ, AS A VALUE (owner, Jan 2 2027)
 *
 * "Instead of the new card to show the live Square apply those values directly to
 * the actual card values on the Shadow balances using the True up path just for
 * the shadow page. This will get us a perfect start for the new year."
 *
 * Square has no API for Square Card or loan balances, so the only true figures
 * come from the signed-in Square dashboard and are stored in SquareLiveSnapshot.
 * This hook hands the newest read to the shadow page, keyed by location NAME as
 * Square prints it, so each card can be trued up to Square's own number.
 *
 * Reads only. A failed read leaves the last good snapshot in place.
 */
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export default function useSquareLiveSnapshot(enabled, refreshMs = 0) {
  const [snapshot, setSnapshot] = useState(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    (async () => {
      try {
        const rows = await base44.entities.SquareLiveSnapshot.list('-captured_at', 1);
        if (!cancelled && Array.isArray(rows) && rows[0]) setSnapshot(rows[0]);
      } catch {
        /* keep the last good read */
      }
    })();
    // A page left open must not keep showing the read it opened with (owner,
    // Jan 2 2027: the shadow stamp has to update). One cheap list read per
    // interval, and nothing at all when the caller asks for no polling.
    const timer = refreshMs > 0 ? setInterval(async () => {
      try {
        const rows = await base44.entities.SquareLiveSnapshot.list('-captured_at', 1);
        if (!cancelled && Array.isArray(rows) && rows[0]) setSnapshot(rows[0]);
      } catch { /* keep the last good read */ }
    }, refreshMs) : null;
    return () => { cancelled = true; if (timer) clearInterval(timer); };
  }, [enabled, refreshMs]);

  if (!enabled || !snapshot) return null;

  // Square prints a store's FULL name ("Bonnie Doon Shoppers") while the card
  // config holds the short one ("Bonnie Doon"), so an exact match alone would
  // silently true nothing up. Exact wins; otherwise the longest name that
  // contains the other is the store.
  const findBalance = (list, name) => {
    const n = norm(name);
    if (!n) return null;
    let best = null;
    let bestLen = 0;
    for (const x of list || []) {
      const m = norm(x?.location_name);
      if (!m) continue;
      const balance = Number(x?.balance) || 0;
      if (m === n) return balance;
      if (m.includes(n) || n.includes(m)) {
        const len = Math.min(m.length, n.length);
        if (len > bestLen) { best = balance; bestLen = len; }
      }
    }
    return best;
  };

  return {
    capturedAt: snapshot.captured_at || null,
    cards: snapshot.cards || [],
    loans: snapshot.loans || [],
    cardTotal: Number(snapshot.card_total) || 0,
    loanTotal: Number(snapshot.loan_total) || 0,
    foldersTotal: Number(snapshot.folders_total) || 0,
    cardFor: (name) => findBalance(snapshot.cards, name),
    loanFor: (name) => findBalance(snapshot.loans, name),
  };
}
