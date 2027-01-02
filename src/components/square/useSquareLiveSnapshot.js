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

export default function useSquareLiveSnapshot(enabled) {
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
    return () => { cancelled = true; };
  }, [enabled]);

  if (!enabled || !snapshot) return null;

  const byName = new Map();
  for (const c of snapshot.cards || []) byName.set(norm(c?.location_name), Number(c?.balance) || 0);
  for (const l of snapshot.loans || []) byName.set(`${norm(l?.location_name)}|loan`, Number(l?.balance) || 0);

  return {
    capturedAt: snapshot.captured_at || null,
    cards: snapshot.cards || [],
    loans: snapshot.loans || [],
    cardTotal: Number(snapshot.card_total) || 0,
    loanTotal: Number(snapshot.loan_total) || 0,
    foldersTotal: Number(snapshot.folders_total) || 0,
    cardFor: (name) => (byName.has(norm(name)) ? byName.get(norm(name)) : null),
    loanFor: (name) => (byName.has(`${norm(name)}|loan`) ? byName.get(`${norm(name)}|loan`) : null),
  };
}
