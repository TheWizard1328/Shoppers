/**
 * COD card-spend badge — the Square card pill (owner request Dec 24 2026).
 *
 * "on the Add To Route form and the Edit Delivery form I need a Square card image
 * badge like on the Stores page cards. Place it next to the COD Required Checkbox
 * and text. Clicking it will change it from green(Default) to red and back
 * Red = Not Swiped / Green = Card Spend" — then "can we also add it here to the
 * delivery stop cards".
 *
 * Green (#16a34a) = Card Spend, red (#dc2626) = Not Tapped / Not Swiped, same
 * lucide CreditCard mark and Badge shape as StoreCard.jsx, so the forms, the stop
 * cards and the Square Balances pill all read as one thing.
 *
 * Two modes:
 *   • controlled (the delivery forms): pass `cardSpend` and `onToggle`, the form
 *     owns the state until it saves.
 *   • live (the stop cards): pass only `delivery`, and the badge writes the stop
 *     itself through the offline-first gateway plus the shared Square marks row,
 *     so the card totals on Square Balances agree the moment it is tapped.
 */
import { useEffect, useState } from 'react';
import { CreditCard } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { syncCodCardSpendMark } from './codCardSpendMarkSync';

export const CARD_SPEND_GREEN = '#16a34a';
export const NOT_TAPPED_RED = '#dc2626';

/** A stop reads as Card Spend unless it was explicitly marked Not Swiped. */
export const isCodCardSpend = (delivery) => delivery?.cod_card_spend_expected !== false;

const toggleLabelFor = (cardSpend) => cardSpend
  ? 'Card spend: this COD is swiped on the Square card. Click for Not Tapped.'
  : 'Not tapped: this COD is not going on the Square card. Click for Card Spend.';

export default function CodCardSpendBadge({
  delivery = null,
  cardSpend: cardSpendProp = undefined,
  onToggle = null,
  disabled = false,
  readOnly = false,
  size = 'xs',
  className = '',
  currentUserId = null,
  // 'onBar' adds a white ring: the green pill would otherwise disappear against
  // the green COD Collected bar it sits on.
  variant = 'plain',
}) {
  const controlled = typeof cardSpendProp === 'boolean';
  const [local, setLocal] = useState(controlled ? cardSpendProp : isCodCardSpend(delivery));
  const [busy, setBusy] = useState(false);

  // Follow the record when it changes underneath us (another device, a balances
  // tap, a form save) but never fight an in-flight tap.
  useEffect(() => {
    if (controlled) setLocal(cardSpendProp);
  }, [controlled, cardSpendProp]);
  useEffect(() => {
    if (!controlled && !busy) setLocal(isCodCardSpend(delivery));
  }, [controlled, busy, delivery?.id, delivery?.cod_card_spend_expected]);

  const cardSpend = controlled ? cardSpendProp : local;
  const iconSize = size === 'sm' ? 'w-3.5 h-3.5' : 'w-3 h-3';
  const pad = size === 'sm' ? 'px-2 py-1' : 'px-1.5 py-0.5';
  const label = toggleLabelFor(cardSpend);

  const handleClick = async (event) => {
    event?.stopPropagation?.();
    if (disabled || readOnly || busy) return;
    const next = !cardSpend;
    if (controlled) {
      onToggle?.(next);
      return;
    }
    if (!delivery?.id) return;
    setLocal(next);
    setBusy(true);
    try {
      // Offline-first: the same gateway every other stop-card write uses, so the
      // tap lands in IndexedDB and syncs when the device is back online.
      const { updateDeliveryLocal } = await import('@/components/utils/offlineMutations');
      await updateDeliveryLocal(String(delivery.id), { cod_card_spend_expected: next }, { skipSmartRefresh: true });
    } catch (err) {
      console.warn('[CodCardSpendBadge] stop write failed:', err?.message || err);
      setLocal(!next); // put the pill back rather than lie about the record
      setBusy(false);
      return;
    }
    // Keep Square Balances in step: red never deducts from the card estimate,
    // green deducts. Fire-and-forget so a slow settings write never blocks the tap.
    syncCodCardSpendMark(String(delivery.id), next, currentUserId).catch(() => {});
    try {
      window.dispatchEvent(new CustomEvent('rxdeliver:cod-card-spend-changed', {
        detail: { deliveryId: String(delivery.id), cardSpend: next },
      }));
    } catch { /* non-fatal */ }
    setBusy(false);
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={disabled || readOnly || busy}
      title={readOnly ? label : label}
      aria-label={label}
      aria-pressed={cardSpend}
      data-cod-card-badge={cardSpend ? 'card_spend' : 'not_tapped'}
      data-cod-card-badge-source={controlled ? 'form' : 'stop_card'}
      className={`inline-flex items-center rounded-md transition-transform active:scale-95 focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60 disabled:pointer-events-none ${className}`}>
      <Badge
        className={`${pad} text-xs font-medium rounded-md inline-flex items-center gap-1 border-transparent shadow${variant === 'onBar' ? ' ring-2 ring-white/80' : ''}`}
        style={{ backgroundColor: cardSpend ? CARD_SPEND_GREEN : NOT_TAPPED_RED, color: '#ffffff' }}>
        <CreditCard className={iconSize} />
      </Badge>
    </button>
  );
}
