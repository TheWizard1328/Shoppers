import { useEffect, useState } from 'react';
import { base44 } from '@/api/base44Client';

/**
 * CARD-TO-CARD TRANSFERS PROVEN FROM TWO SQUARE READS (owner request Jan 2 2027)
 *
 * "Plus the store cards and the card transfers since true up section need to be
 * showing the transfer items when detected."
 *
 * Square's API cannot see a card-to-card transfer at all, so the only proof is
 * two dashboard reads: if between read A and read B one card lost exactly what
 * another gained, that money moved between those two cards. Each such pair is
 * recorded once (pair_key), then shown in the Card Transfers list and on both
 * cards. Nothing here guesses: a one-sided move (a spend, a sale) is not a
 * transfer and is ignored.
 *
 * Shadow only, and read-only towards the balances: it writes its own
 * SquareDetectedTransfer rows and nothing else.
 */
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const diffPairs = (rows) => {
  const out = [];
  const asc = [...(rows || [])].sort((a, b) => String(a.captured_at || '').localeCompare(String(b.captured_at || '')));
  for (let i = 1; i < asc.length; i += 1) {
    const prev = asc[i - 1];
    const cur = asc[i];
    if (!prev?.id || !cur?.id || !prev.captured_at || !cur.captured_at) continue;
    if (String(prev.captured_at) === String(cur.captured_at)) continue;
    const prevBy = new Map((prev.cards || []).map((c) => [norm(c.location_name), Number(c.balance) || 0]));
    const deltas = [];
    for (const card of cur.cards || []) {
      const key = norm(card.location_name);
      if (!prevBy.has(key)) continue;
      const cents = Math.round((Number(card.balance) || 0) * 100) - Math.round(prevBy.get(key) * 100);
      if (cents !== 0) deltas.push({ name: card.location_name, cents });
    }
    if (deltas.length !== 2) continue;
    const up = deltas.find((d) => d.cents > 0);
    const down = deltas.find((d) => d.cents < 0);
    if (!up || !down || up.cents !== Math.abs(down.cents)) continue;
    out.push({
      pair_key: `${prev.id}>${cur.id}`,
      detected_at: new Date().toISOString(),
      occurred_at: cur.captured_at,
      from_location_name: down.name,
      to_location_name: up.name,
      amount: up.cents / 100,
      prev_snapshot_id: prev.id,
      snapshot_id: cur.id,
      note: 'One card lost exactly what another gained between two Square reads'
    });
  }
  return out;
};

export default function useSquareDetectedTransfers(enabled) {
  const [transfers, setTransfers] = useState([]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    (async () => {
      try {
        const snapshots = await base44.entities.SquareLiveSnapshot.list('-captured_at', 12);
        const found = diffPairs(Array.isArray(snapshots) ? snapshots : []);
        let existing = [];
        try {
          existing = await base44.entities.SquareDetectedTransfer.list('-occurred_at', 200);
        } catch { existing = []; }
        const known = new Set((existing || []).map((t) => String(t.pair_key || '')));
        const fresh = found.filter((t) => !known.has(t.pair_key));
        const created = [];
        for (const t of fresh) {
          try {
            const rec = await base44.entities.SquareDetectedTransfer.create(t);
            if (rec) created.push(rec);
          } catch { /* one failed record must not stop the rest */ }
        }
        if (!cancelled) setTransfers([...(existing || []), ...created]);
      } catch {
        /* a failed diff leaves the list as it was */
      }
    })();
    return () => { cancelled = true; };
  }, [enabled]);

  return transfers;
}
