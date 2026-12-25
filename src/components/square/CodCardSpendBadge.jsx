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
import { applyCodCardSpend, optimisticCodCardSpend, subscribeCodCardSpend } from './codCardSpendStore';
import { useStoreHasSquareCard } from './useSquareStoreLink';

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
  // OWNER RULE (Dec 24 2026): a store with no Square card assigned has nothing
  // for this COD to sit on, so the pill is disabled. The stop cards carry the
  // store on the delivery; the delivery forms pass it explicitly.
  storeId = null,
  // 'onBar' adds a white ring: the green pill would otherwise disappear against
  // the green COD Collected bar it sits on.
  variant = 'plain',
}) {
  const controlled = typeof cardSpendProp === 'boolean';
  const deliveryId = delivery?.id ?? null;
  // A live tap outranks the record until the record catches up, so the pill the
  // driver just tapped never snaps back to the old colour while the write lands.
  const [local, setLocal] = useState(() => {
    if (controlled) return cardSpendProp;
    const pending = optimisticCodCardSpend(deliveryId);
    return pending == null ? isCodCardSpend(delivery) : pending;
  });
  const [busy, setBusy] = useState(false);

  // Follow the record when it changes underneath us (another device, a balances
  // tap, a form save) but never fight an in-flight tap.
  useEffect(() => {
    if (controlled) setLocal(cardSpendProp);
  }, [controlled, cardSpendProp]);
  useEffect(() => {
    if (controlled) return;
    const pending = optimisticCodCardSpend(deliveryId);
    setLocal(pending == null ? isCodCardSpend(delivery) : pending);
  }, [controlled, deliveryId, delivery?.cod_card_spend_expected]);
  // Any tap anywhere in the app repaints every pill for that stop at once.
  useEffect(() => {
    if (controlled) return;
    return subscribeCodCardSpend((changedId, cardSpend) => {
      if (deliveryId != null && String(changedId) === String(deliveryId)) setLocal(cardSpend);
    });
  }, [controlled, deliveryId]);

  // ONE COLOUR EVERYWHERE (owner rule Dec 25 2026): "all of the Card tapped badges
  // on the stop cards, and Edit Delivery form show the correct Green or red to
  // match the Balances page." The store is seeded from the same marks row the
  // balances page paints from and is updated on every tap, so it outranks the
  // record here too. Undefined (marks not loaded yet) falls back to the prop on a
  // controlled form or to the delivery flag on a stop card.
  const seeded = optimisticCodCardSpend(deliveryId);
  const cardSpend = typeof seeded === 'boolean' ? seeded : (controlled ? cardSpendProp : local);
  const iconSize = size === 'sm' ? 'w-3.5 h-3.5' : 'w-3 h-3';
  const pad = size === 'sm' ? 'px-2 py-1' : 'px-1.5 py-0.5';
  // null while the linkage read is in flight, so a slow read never disables a
  // pill that should work.
  const resolvedStoreId = storeId ?? delivery?.store_id ?? null;
  const storeHasSquareCard = useStoreHasSquareCard(resolvedStoreId);
  const noSquareCard = storeHasSquareCard === false;
  const isDisabled = disabled || noSquareCard;
  const label = noSquareCard
    ? 'This store has no Square card assigned, so this COD cannot be marked as card spend.'
    : toggleLabelFor(cardSpend);

  const handleClick = async (event) => {
    event?.stopPropagation?.();
    if (isDisabled || readOnly) return; // a fast second tap is fine: the store keeps the newest choice
    const next = !cardSpend;
    if (controlled) {
      onToggle?.(next);
      return;
    }
    if (!delivery?.id) return;
    setLocal(next);
    setBusy(true);
    // ONE tap does two things at once: the colour and the card math move for the
    // whole app immediately (the store notifies every view on this tick), and the
    // write is queued durably so an offline tap still lands later.
    applyCodCardSpend(String(delivery.id), next, { by: currentUserId });
    try {
      // Offline-first: the same gateway every other stop-card write uses, so the
      // flag lands in IndexedDB and syncs when the device is back online.
      const { updateDeliveryLocal } = await import('@/components/utils/offlineMutations');
      await updateDeliveryLocal(String(delivery.id), { cod_card_spend_expected: next }, { skipSmartRefresh: true });
    } catch (err) {
      console.warn('[CodCardSpendBadge] stop write failed:', err?.message || err);
      // The delivery flag stays queued by the offline layer, so the pill keeps
      // the driver's choice; only a hard failure puts the colour back.
      setLocal(!next);
      applyCodCardSpend(String(delivery.id), !next, { by: currentUserId });
      setBusy(false);
      return;
    }
    setBusy(false);
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={isDisabled || readOnly}
      title={label}
      aria-label={label}
      aria-pressed={cardSpend}
      data-cod-card-badge={cardSpend ? 'card_spend' : 'not_tapped'}
      data-cod-card-badge-source={controlled ? 'form' : 'stop_card'}
      data-cod-card-badge-disabled={isDisabled ? 'true' : 'false'}
      data-cod-card-badge-store-linked={noSquareCard ? 'no' : (storeHasSquareCard === true ? 'yes' : 'unknown')}
      className={`inline-flex items-center rounded-md transition-transform active:scale-95 focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60 disabled:pointer-events-none ${className}`}>
      <Badge
        className={`${pad} text-xs font-medium rounded-md inline-flex items-center gap-1 border-transparent shadow${variant === 'onBar' ? ' ring-2 ring-white/80' : ''}`}
        style={{ backgroundColor: cardSpend ? CARD_SPEND_GREEN : NOT_TAPPED_RED, color: '#ffffff' }}>
        <CreditCard className={iconSize} />
      </Badge>
    </button>
  );
}
