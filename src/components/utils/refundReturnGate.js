/**
 * When does a failed COD become a refund request?
 *
 * OWNER RULE (Dec 24 2026): "a refund request should only be sent out to the
 * dispatchers and app owner if the failed delivery has had its return button
 * clicked because we are still able to collect on those failed cods if the
 * delivery is retried successfully later. So it's only once the failed delivery
 * has had its return button clicked that the refund requested path should be ran
 * not when the delivery is marked failed."
 *
 * So the trigger is the RETURN, not the failure. A failed COD still has money on
 * it that the driver can collect on a successful retry, so flagging it the moment
 * it fails sent dispatchers chasing refunds that were never owed. Only when the
 * Rx is coming back to the store is the money genuinely not coming in.
 *
 * What the return button writes on the ORIGINAL failed stop (both paths in
 * handleCreateReturn and stopCardReturnActions):
 *   • delivery_notes gains a dated '[Returned]' line, or '[DMR Return]' for a
 *     DMR return (handleCreateReturn lines ~174 and ~746);
 *   • cod_returned_at is stamped when the stop carries a COD amount
 *     (stopCardReturnActions ~152), which is exactly the case the badge covers.
 *
 * The note is the durable signal because it is written on every return path and
 * survives a failed timestamp write; cod_returned_at is the timestamp audit. A
 * hand-typed brace instead of a bracket was the cause of the Dec 15 2026 report
 * (Catalina Cammayo), so the closing character accepts ] or } or a space.
 *
 * Deliberately NOT a return signal: the stop merely being failed, the COD amount,
 * or a '[Retried]' note (a retry means the money is being collected, so the
 * caller clears those separately).
 *
 * Pure on purpose: no React, no SDK, so the gate can be tested directly.
 *
 * @param {object} delivery — a Delivery record (original failed stop)
 * @returns {boolean} true when the return button has been used on this stop
 */
export function hasReturnRecorded(delivery) {
  if (!delivery || typeof delivery !== 'object') return false;
  if (String(delivery.cod_returned_at || '').trim()) return true;
  const notes = String(delivery.delivery_notes || '');
  return /\[(?:dmr\s+return(?:ed)?|returned)[\s\]}]/i.test(notes);
}

export default hasReturnRecorded;
