import { useCallback, useEffect, useRef, useState } from "react";
import { base44 } from "@/api/base44Client";
import { edmontonBusinessDayKey } from "@/components/utils/albertaTime";

/**
 * useManualSwipes — OWNER REQUEST (Nov 22 2026): Square's API cannot see a cart
 * that was swiped but never rung up, so the strip can only show what Square
 * exposes. This hook backs the manual fallback: a store logs the swipe it knows
 * about (amount, card, date) and it stays on the card until a collected
 * delivery matches it or someone dismisses it.
 */
export default function useManualSwipes(enabled) {
  const [rows, setRows] = useState([]);
  // OWNER REQUEST (Dec 4 2026): "when a match is found for the Logged swipe I
  // want it remain visible till the end of the day like the collected items do
  // and marked as matched". A matched swipe keeps deducting nothing (it is no
  // longer open money) but stays on the card until the Square Balances business
  // day rolls at 05:00 Edmonton, carrying the delivery's patient name and store
  // badge. Kept in its own list so the card math still sees open rows only.
  const [matchedRows, setMatchedRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const rowsRef = useRef([]);
  const load = useCallback(async () => {
    if (!enabled) return;
    try {
      // ONE read for both states: open rows plus the ones a delivery matched
      // today, so the strip can show them together without a second query.
      const page = await base44.entities.PendingCardSwipe.filter(
        { status: { $in: ['open', 'cleared'] } },
        { sort: '-swiped_at', limit: 200 }
      );
      const all = Array.isArray(page) ? page : (page?.items || []);
      const open = all.filter((r) => String(r?.status || '') === 'open');
      const todayKey = edmontonBusinessDayKey(new Date());
      const matched = all.filter((r) => {
        if (String(r?.status || '') !== 'cleared') return false;
        if (String(r?.cleared_by || '') !== 'matched') return false;
        const at = r?.cleared_at ? new Date(r.cleared_at) : null;
        if (!at || isNaN(at.getTime())) return false;
        return edmontonBusinessDayKey(at) === todayKey;
      });
      rowsRef.current = open;
      setRows(open);
      setMatchedRows(matched);
    } catch (e) {
      console.warn('[ManualSwipes] load failed:', e?.message || e);
    }
  }, [enabled]);
  useEffect(() => {
    if (!enabled) return;
    load();
    const t = setInterval(load, 120000);
    return () => clearInterval(t);
  }, [enabled, load]);
  const add = useCallback(async (data) => {
    setBusy(true);
    try {
      const rec = await base44.entities.PendingCardSwipe.create({ ...data, status: 'open' });
      rowsRef.current = [rec, ...rowsRef.current];
      setRows((prev) => [rec, ...prev]);
      return rec;
    } finally {
      setBusy(false);
    }
  }, []);
  const close = useCallback(async (id, how, deliveryId = null, patch = null) => {
    const clearedAt = new Date().toISOString();
    const payload = {
      status: how === 'matched' ? 'cleared' : 'dismissed',
      cleared_by: how,
      cleared_delivery_id: deliveryId || undefined,
      cleared_at: clearedAt,
      ...(patch && typeof patch === 'object' ? patch : {})
    };
    try {
      await base44.entities.PendingCardSwipe.update(id, payload);
      const closed = rowsRef.current.find((r) => String(r.id) === String(id)) || { id };
      rowsRef.current = rowsRef.current.filter((r) => String(r.id) !== String(id));
      setRows((prev) => prev.filter((r) => String(r.id) !== String(id)));
      // Move it straight into the matched list so the row stays on the card
      // marked Matched the moment the delivery matches, no reload needed.
      if (how === 'matched') {
        setMatchedRows((prev) => [{ ...closed, ...payload, id }, ...prev.filter((r) => String(r.id) !== String(id))]);
      } else {
        // OWNER REPORT (Dec 5 2026): "the x to delete the pending swipes does not
        // work." A MATCHED row lives in matchedRows, and dismissing it only
        // touched rows, so it stayed on the card until the 2-minute reload
        // finally dropped it. Drop it from both lists now.
        setMatchedRows((prev) => prev.filter((r) => String(r.id) !== String(id)));
      }
      // Re-read so the strip shows the record's real state, not just the guess.
      load();
    } catch (e) {
      console.warn('[ManualSwipes] close failed:', e?.message || e);
    }
  }, [load]);
  return { rows, matchedRows, busy, add, close, reload: load };
}