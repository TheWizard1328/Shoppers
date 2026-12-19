/**
 * WHERE A REFUNDED COD BELONGS ON THE SQUARE BALANCES PAGE
 *
 * Owner rule (Dec 19 2026): "any COD deliveries that are awaiting a refund should
 * be staying in the Uncollected sections and not the collected section of the
 * Square Balances page. Once it has been marked refunded, then it moves to the
 * collected section, it's amount to collect is then returned to the card balance
 * and it is removed from the square Catalogue items list."
 *
 * Two distinct states, two distinct places:
 *   • REQUESTED (cod_refund_requested, or a Refund row in cod_payments, and no
 *     cod_refunded_at yet): the money is still to collect. The row lives in
 *     Uncollected Today / Past uncollected and in the Uncollected By Driver
 *     cards, badged 'Refunding' in orange. Its Square catalogue item is still
 *     ACTIVE because a request never touches Square, so the catalogue pass
 *     keeps painting it.
 *   • REFUNDED (cod_refunded_at stamped by refundCodDelivery): the row moves to
 *     Collected with a 'Refunded' badge, the full amount is credited back to the
 *     card balance by the summary math (no fee, loan or folder slice), and its
 *     Square catalogue item has been deleted, so it can never resurface in
 *     Uncollected.
 *
 * This replaces the Dec 18 rule that held requested refunds OFF the Uncollected
 * lists and showed them in Collected as 'Refunding'.
 */

/** The refund has been PROCESSED: refundCodDelivery stamped cod_refunded_at. */
export const isCodRefunded = (delivery) => !!String(delivery?.cod_refunded_at || '');

/** A refund is only REQUESTED: flagged (or carrying a Refund payment row) and not processed yet. */
export const isCodRefundRequested = (delivery) => {
  if (!delivery) return false;
  if (isCodRefunded(delivery)) return false;
  if (delivery.cod_refund_requested === true) return true;
  const payments = Array.isArray(delivery.cod_payments) ? delivery.cod_payments : [];
  return payments.some((pm) => String(pm?.type || '').toLowerCase().startsWith('refund'));
};

/**
 * Which section of the page the COD's row belongs in.
 * 'uncollected' | 'collected' | null (not a refund case — the normal rules decide).
 */
export const refundSectionFor = (delivery) => {
  if (isCodRefunded(delivery)) return 'collected';
  if (isCodRefundRequested(delivery)) return 'uncollected';
  return null;
};
