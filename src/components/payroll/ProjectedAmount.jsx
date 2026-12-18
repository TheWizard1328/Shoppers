import React from 'react';
import { formatPayrollAmount } from '@/components/utils/currencyFormat';

/**
 * The bracketed projected figure that sits beside "Gross:" and "Net:" on the
 * payroll screens (owner request Dec 17 2026: "right on the same line next to the
 * word net in brackets"). Inherits the row's colour so Gross stays neutral and Net
 * stays emerald, and prints nothing at all when there is no honest projection —
 * a past or future period, or a driver with no pace and no history.
 */
export default function ProjectedAmount({ value, title = 'Projected for this pay period' }) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return (
    <span
      title={title}
      style={{
        marginLeft: 4,
        fontSize: '0.78em',
        fontWeight: 600,
        opacity: 0.78,
        whiteSpace: 'nowrap',
      }}
    >
      (~${formatPayrollAmount(amount)})
    </span>
  );
}
