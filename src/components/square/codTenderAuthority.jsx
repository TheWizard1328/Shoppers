/**
 * codTenderAuthority — ONE rule for what a COD's collection type is.
 *
 * OWNER RULE (Dec 5 2026): "There has to be a better way to make sure that what
 * is on each COD delivery is what we see on the Square balances page."
 *
 * The delivery's own cod_payments IS the answer, and nothing else may decide it:
 * no Square ledger row, no card brand, no timestamps, no note markers, no
 * collection stamps. Those are evidence about money that moved, never evidence
 * about what the delivery says, and every past bug in this area came from letting
 * one of them outvote the delivery.
 *
 *   Collected   = the delivery records a card tender (Debit or Credit).
 *   Uncollected = every other COD that still owes money (Cash, E-Transfer,
 *                 Cheque, or nothing recorded yet).
 *
 * Square still supplies the money detail ON a collected row (fee, loan, folder,
 * settle) because that is arithmetic, not a collection type. Correcting a COD
 * means correcting the delivery, and the page follows within the same render, so
 * a row can never disagree with its delivery again.
 */
import { normalizeCodType } from '@/components/utils/codPaymentTypes';

export const CARD_TENDER_TYPES = ['debit', 'credit'];

/** Everything the page needs to know about one delivery's tender, from that delivery alone. */
export function codTenderOf(delivery) {
  const rows = Array.isArray(delivery?.cod_payments) ? delivery.cod_payments : [];
  const types = rows.map((p) => normalizeCodType(p?.type)).filter(Boolean);
  return {
    types,
    isCard: types.some((t) => CARD_TENDER_TYPES.includes(t)),
    isCashLike: types.some((t) => t === 'cash' || t === 'e-transfer'),
    isCheque: types.includes('cheque'),
    recorded: types.length > 0,
  };
}

/** Collected on a card: the delivery says Debit or Credit. Nothing else counts. */
export const codIsCollectedOnCard = (delivery) => codTenderOf(delivery).isCard;

/** Still owed: any COD whose own record is not a card tender. */
export const codIsUncollected = (delivery) => !codTenderOf(delivery).isCard;

/** The badge word for a row, read straight off the delivery. */
export const codTenderLabel = (delivery) => {
  const t = codTenderOf(delivery);
  if (t.types.includes('debit')) return 'Debit';
  if (t.types.includes('credit')) return 'Credit';
  if (t.isCheque) return 'Cheque';
  if (t.types.includes('e-transfer')) return 'E-Trans';
  return 'Cash';
};
