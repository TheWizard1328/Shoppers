/**
 * "Does this store have a Square card?" — one shared answer for the UI.
 *
 * OWNER RULE (Dec 24 2026): "the card spend badge on the Add to route, Edit
 * Delivery & Stop Cards should be disabled for stores that do not have a Square
 * Card assigned to them."
 *
 * A store's card is the same linkage the rest of the app uses for Square money
 * (StopCardActionButtons' hasValidSquareLocation, SquareBalancesView's
 * store→location map, and the refund badge): square_location_config_id must
 * resolve to a SquareLocationConfig carrying a real square_location_id. No card
 * means the COD cannot sit on a card balance at all, so the pill has nothing to
 * mean and must not be tappable.
 *
 * Offline-first and app-wide: every badge on a page shares ONE read, and the
 * answer is `null` (unknown) until it arrives, which the caller treats as "leave
 * the pill alone" — a slow or failed read must never disable a badge by mistake.
 */
import { useEffect, useState } from 'react';
import { getLinkedStoreLocationMap } from './squareStoreLink';

const shared = { map: null, settled: false, promise: null };
const listeners = new Set();
const notify = () => {
  listeners.forEach((fn) => { try { fn(); } catch (_) { /* a listener must never break the UI */ } });
};

const ensureLoaded = () => {
  if (shared.settled || shared.promise) return;
  shared.promise = getLinkedStoreLocationMap()
    .then((map) => { shared.map = map || null; })
    .catch(() => { shared.map = null; })
    .finally(() => { shared.settled = true; shared.promise = null; notify(); });
};

/**
 * true  = the store has a Square card (the pill works)
 * false = the store has no Square card (the pill is disabled)
 * null  = still loading, no store id, or the linkage could not be read
 */
export function useStoreHasSquareCard(storeId) {
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = () => bump((n) => n + 1);
    listeners.add(fn);
    ensureLoaded();
    return () => { listeners.delete(fn); };
  }, []);

  const id = String(storeId || '').trim();
  if (!id) return null;
  if (!shared.settled) return null;
  if (!shared.map) return null;
  return shared.map.has(id);
}

export default useStoreHasSquareCard;
