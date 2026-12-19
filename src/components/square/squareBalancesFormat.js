/**
 * Money formatting shared by the Square Balances page and the card COD list it
 * renders. Extracted with CardCodList (code scan Dec 19 2026, finding #1) so the
 * list no longer has to reach back into the page module for one helper.
 */
// OWNER REQUEST (Dec 9 2026): a negative pending swipe is money back onto the
// card, so it has to read -$5.00, not $-5.00.
export const fmtMoney = (n) => {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return v < 0 ? `-$${Math.abs(v).toFixed(2)}` : `$${v.toFixed(2)}`;
};
