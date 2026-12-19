import { normalizeCodType } from '@/components/utils/codPaymentTypes';

export function matchesDeliveryCodFilter(delivery, selectedCodFilter) {
  if (selectedCodFilter === 'all_deliveries') return true;

  const codAmount = Number(delivery?.cod_total_amount_required || 0);
  const legacyAmount = Number(delivery?.cod_amount || 0);
  const codPayments = Array.isArray(delivery?.cod_payments) ? delivery.cod_payments : [];
  // Normalize the money-type value to "cheque". The COD type was renamed from
  // "Check" to "Cheque"; legacy records may still carry "Check" in cod_payments
  // or the deprecated cod_payment_type field, so map the old spelling on read.
  // 'Check' → 'cheque' (renamed) and every e-transfer spelling → 'e-transfer'
  // (owner spec Nov 20 2026: E-Transfer is a first-class COD collection type).
  const normalizeType = (value) => normalizeCodType(value);
  const paymentTypes = codPayments.map((payment) => normalizeType(payment?.type));
  const legacyType = normalizeType(delivery?.cod_payment_type);

  if (selectedCodFilter === 'all') {
    const hasPaymentType = paymentTypes.some((type) => ['cash', 'debit', 'credit', 'cheque', 'e-transfer', 'archived'].includes(type));
    const hasLegacyType = ['cash', 'debit', 'credit', 'cheque', 'e-transfer', 'archived'].includes(legacyType);
    return codAmount > 0 || legacyAmount > 0 || hasPaymentType || hasLegacyType;
  }

  // REFUND (owner request Dec 18 2026): a refund is a STATE on the delivery
  // (cod_refunded_at), not a payment row, so it is matched from that stamp —
  // plus any legacy row that literally stored the word.
  if (normalizeType(selectedCodFilter) === 'refund') {
    return !!String(delivery?.cod_refunded_at || '') || paymentTypes.includes('refund') || legacyType === 'refund';
  }

  return paymentTypes.includes(selectedCodFilter) || legacyType === selectedCodFilter;
}