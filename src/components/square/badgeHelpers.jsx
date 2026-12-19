import React from 'react';
import { Badge } from '@/components/ui/badge';
import { CheckCircle, XCircle, Clock, RefreshCw } from 'lucide-react';

export const getStatusBadge = (status) => {
  const config = {
    pending: { color: 'bg-amber-100 text-amber-800', icon: Clock },
    completed: { color: 'bg-green-100 text-green-800', icon: CheckCircle },
    failed: { color: 'bg-red-100 text-red-800', icon: XCircle },
    cancelled: { color: 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200', icon: XCircle },
    refunded: { color: 'bg-purple-100 text-purple-800', icon: RefreshCw }
  };
  const cfg = config[status] || config.pending;
  const Icon = cfg.icon;
  return (
    <Badge className={`${cfg.color} gap-1`}>
      <Icon className="w-3 h-3" />
      {status}
    </Badge>
  );
};

export const getTypeBadge = (type) => {
  const config = {
    prepayment: 'bg-blue-100 text-blue-800',
    collection: 'bg-emerald-100 text-emerald-800',
    refund: 'bg-purple-100 text-purple-800'
  };
  return <Badge className={config[type] || 'bg-slate-100 dark:bg-slate-800'}>{type}</Badge>;
};

export const getPaymentMethodBadge = (method) => {
  if (!method) return null;
  
  // Normalize method to lowercase for consistent matching
  const normalizedMethod = String(method).toLowerCase();
  
  // Parse card type from credit card methods (e.g., "credit_visa", "credit_mastercard")
  let displayMethod = normalizedMethod;
  let className = 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200';
  
  if (normalizedMethod.startsWith('cash')) {
    displayMethod = 'Cash';
    className = 'bg-green-100 text-green-800';
  } else if (normalizedMethod.startsWith('debit')) {
    displayMethod = 'Debit';
    className = 'bg-blue-100 text-blue-800';
  } else if (normalizedMethod.startsWith('credit')) {
    // Extract card type if available (e.g., "credit_visa" -> "Visa")
    const cardType = normalizedMethod.replace('credit_', '').replace('credit-', '');
    if (cardType && cardType !== 'credit') {
      displayMethod = `Credit (${cardType.charAt(0).toUpperCase() + cardType.slice(1)})`;
    } else {
      displayMethod = 'Credit';
    }
    className = 'bg-purple-100 text-purple-800';
  } else if (normalizedMethod.startsWith('check') || normalizedMethod.startsWith('cheque')) {
    displayMethod = 'Cheque';
    className = 'bg-amber-100 text-amber-800';
  } else if (normalizedMethod.startsWith('e-transfer') || normalizedMethod.startsWith('etransfer') || normalizedMethod.startsWith('e_transfer') || normalizedMethod.startsWith('e transfer')) {
    // E-Transfer (owner spec Nov 20 2026) — treated like cash everywhere, but
    // labelled so the driver/dispatcher can see how it came in.
    displayMethod = 'E-Transfer';
    className = 'bg-emerald-100 text-emerald-800';
  } else if (normalizedMethod.startsWith('archived')) {
    displayMethod = 'Archived';
    className = 'bg-blue-100 text-blue-800';
  } else if (normalizedMethod.startsWith('refund')) {
    // Refund collection type (owner request Dec 18 2026) — red, like Failed.
    displayMethod = 'Refund';
    className = 'bg-red-100 text-red-800';
  }
  
  return <Badge className={className}>{displayMethod}</Badge>;
};