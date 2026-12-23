import { Badge } from "@/components/ui/badge";
import { Phone, Bell, BellOff, Mailbox, StickyNote, PenLine, DoorClosed, Thermometer } from "lucide-react";
import HelpTooltip, { HELP_CONTENT } from "../common/HelpTooltip";
import { isFirstDeliveryPatient } from '@/components/utils/patientHistoryUtils';

const TEMP_MIN = 2;
const TEMP_MAX = 8;

/**
 * Owner rule (Nov 13 2026): once a patient has ANY recorded history, no stop of
 * theirs is ever "first" — a stale first_delivery flag on the delivery (or the
 * words "first delivery" in its notes) must not resurrect the N badge.
 */
export function patientHasRecordedHistory(patient) {
  if (!patient) return false;
  if (Array.isArray(patient.delivery_history) && patient.delivery_history.length > 0) return true;
  return !!patient.last_delivery_date;
}

/**
 * FIRST-TIME DELIVERY — one rule for every surface (owner report Nov 23 2026):
 * "patients are being marked as first time delivery on the map marker even
 * though they have history; the delivery cards do not show the badge."
 * The cards already consulted the patient record (delivery_history /
 * last_delivery_date) and stayed quiet, while the map marker read the raw
 * delivery.first_delivery flag, which is stamped at creation and goes stale
 * when the patient's last_delivery_date was never written. Both now call this.
 */
export function isFirstDeliveryForDisplay(delivery, patient) {
  if (!delivery) return false;
  if (patientHasRecordedHistory(patient)) return false;
  return delivery.first_delivery === true
    || (patient && isFirstDeliveryPatient(patient))
    || !!delivery.delivery_notes?.toLowerCase().includes('first delivery')
    || !!delivery.delivery_instructions?.toLowerCase().includes('first delivery');
}

export function getCodSymbolColor(delivery) {
  const paymentTypes = Array.from(
    new Set((delivery?.cod_payments || []).map((payment) => String(payment?.type || '').toLowerCase()).filter(Boolean))
  );

  // Blue if the COD was Archived (written off via the Square page Archive action)
  if (paymentTypes.some((type) => type === 'archived')) return '#2563eb';

  // Green if collected via a direct payment — Debit, Credit, or Cheque
  // (cheque = money taken directly, same as cards; only cash awaits deposit)
  if (paymentTypes.some((type) => type === 'debit' || type === 'credit' || type === 'cheque' || type === 'check')) return '#16a34a';

  // Red if delivery is complete but not collected by a direct payment
  if (delivery?.status === 'completed') return '#dc2626';

  return 'inherit';
}

export function getCodSymbolColorClass(delivery) {
  const color = getCodSymbolColor(delivery);
  if (color === '#2563eb') return 'text-blue-600';
  if (color === '#16a34a') return 'text-green-600';
  if (color === '#dc2626') return 'text-red-600';
  return '';
}

/**
 * SpecialSymbolsBadges - Centralized single badge for all special delivery symbols
 * 
 * Displays characters ($ N O S) and icons (Thermometer, Phone, Bell, BellOff, Mailbox, StickyNote) in ONE badge
 * Only shown for patient deliveries (not pickups)
 * 
 * @param {Object} props
 * @param {Object} props.delivery - The delivery object
 * @param {Object} props.patient - The patient object (optional)
 * @param {boolean} props.isPickup - Whether this is a pickup (if true, badge is hidden)
 * @param {string} props.size - Size variant: 'sm' (default), 'md', 'lg'
 * @param {string} props.className - Additional CSS classes
 * @param {boolean} props.showHelp - Whether to show the help tooltip icon
 */
export default function SpecialSymbolsBadges({
  delivery,
  patient,
  isPickup = false,
  isInterStore = false,
  size = 'sm',
  className = '',
  showHelp = false,
  fridgeTemp = null,  // live or last recorded temp °C (number), passed from parent
  hidden = false,
}) {
  if (!delivery || hidden) return null;

  // Size configurations - consistent and accessible
  const sizeConfig = {
    sm: {
      badge: 'text-[10px] px-1.5 py-0 h-4',
      icon: 'w-2.5 h-2.5',
      gap: 'gap-0.5',
      text: 'text-[10px]'
    },
    md: {
      badge: 'text-xs px-2 py-0.5 min-h-[22px]',
      icon: 'w-3.5 h-3.5',
      gap: 'gap-1',
      text: 'text-xs'
    },
    lg: {
      badge: 'text-sm px-2.5 py-1 min-h-[26px]',
      icon: 'w-4 h-4',
      gap: 'gap-1',
      text: 'text-sm'
    },
    // Card size - matches StopCard badges (stop order, status, tracking number)
    card: {
      badge: 'text-sm px-2 py-0.5 min-h-[24px] rounded-full',
      icon: 'w-3.5 h-3.5',
      gap: 'gap-0.5',
      text: 'text-sm font-bold'
    }
  };

  const config = sizeConfig[size] || sizeConfig.sm;

  // Special flags
  const hasCOD = (delivery.cod_total_amount_required || 0) > 0;
  const isFirstDelivery = !isPickup && !isInterStore && !patientHasRecordedHistory(patient) && (
    delivery.first_delivery === true ||
    (patient && isFirstDeliveryPatient(patient)) ||
    delivery.delivery_notes?.toLowerCase().includes('first delivery') ||
    delivery.delivery_instructions?.toLowerCase().includes('first delivery')
  );
  const hasOversized = delivery.oversized === true;
  const hasDmrPickup = delivery.dmr_pickup === true;
  const hasSignature = !isPickup && !isInterStore && delivery.signature_needed === true;
  const hasFridgeItem = delivery.fridge_item === true;
  // Delivery preferences (patient-delivery only)
  const hasCallOnArrival = !isPickup && !isInterStore && (delivery.call_upon_arrival || patient?.call_upon_arrival);
  const hasRingBell = !isPickup && !isInterStore && (delivery.ring_bell || patient?.ring_bell) && !(delivery.dont_ring_bell || patient?.dont_ring_bell);
  const hasDontRingBell = !isPickup && !isInterStore && (delivery.dont_ring_bell || patient?.dont_ring_bell);
  const hasMailboxOk = !isPickup && !isInterStore && (delivery.mailbox_ok || patient?.mailbox_ok);
  // Owner spec (Nov 17 2026): BACK DOOR delivery preference gets its own door
  // symbol in the badge, alongside the ring-bell / mailbox preferences.
  const hasBackDoor = !isPickup && !isInterStore && (delivery.back_door || patient?.back_door);
  const hasDriverNotes = !!delivery.delivery_notes;
  // OWNER REQUEST (Dec 10 2026): "for the special symbols badges everywhere in
  // the app, currently the driver notes is the one that has a special symbols
  // badge linked to it, let's also make it so that if there is a patient note
  // the same badge gets shown." The sticky note therefore stands for a note on
  // THIS stop (delivery notes) or a standing note on the patient (patient.notes),
  // and one note symbol is drawn when either exists rather than two identical
  // icons. Patient notes belong to the patient record, so they are patient-stop
  // only, exactly like the other patient preferences in this badge.
  const hasPatientNotes = !isPickup && !isInterStore && !!String(patient?.notes || '').trim();
  const hasAnyNotes = hasDriverNotes || hasPatientNotes;

  // Check if anything should be shown (fridge-only doesn't count for card size since F is hidden there)
  const hasNonFridgeContent = hasCOD || isFirstDelivery || hasOversized || hasDmrPickup || hasSignature ||
    hasCallOnArrival || hasRingBell || hasDontRingBell || hasMailboxOk || hasBackDoor || hasAnyNotes;
  const hasAnyContent = hasNonFridgeContent || (hasFridgeItem && size !== 'card');

  if (!hasAnyContent) return null;

  // Use different base styles for card size vs others
  const isCardSize = size === 'card';
  const badgeBaseClass = isCardSize
    ? `bg-amber-400 !text-slate-900 dark:text-slate-100 mt-1 ${config.badge} font-bold transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 hover:bg-amber-500/80 inline-flex items-center ${config.gap} shadow-sm border border-amber-500/30`
    : `bg-amber-400 !text-slate-900 dark:text-slate-100 mt-1 px-1.5 py-0 text-[10px] font-bold rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 hover:bg-primary/80 h-4 inline-flex items-center gap-0.5 shadow-sm border border-amber-500/30`;

  return (
    <div className="inline-flex items-center gap-1">
      <Badge className={badgeBaseClass}>

        {/* Special flags: $ N O S AH, plus the fridge thermometer */}
        {hasCOD && <span className={isCardSize ? config.text : ''} style={{ color: getCodSymbolColor(delivery) === 'inherit' ? '#0f172a' : getCodSymbolColor(delivery) }}>$</span>}
        {isFirstDelivery && <span className={`${isCardSize ? config.text : ''}`} style={{ color: '#1e40af' }}>N</span>}
        {hasOversized && <span className={`${isCardSize ? config.text : ''}`} style={{ color: '#9a3412' }}>O</span>}
        {hasDmrPickup && <span className={`${isCardSize ? config.text : ''}`} style={{ color: '#7c3aed' }}>D</span>}
        {/* OWNER (Dec 21 2026): "It used to be the letter f for fridge items but we
            got rid of the f and we're just using the thermometer badge now." The F is
            retired on every surface: the fridge marker is the thermometer icon, the
            same one StopCardHeader puts beside the stop number. Card size still omits
            it because the stop card and the immersive top panel each draw their own
            dedicated cyan thermometer badge beside the stop number. */}
        {hasFridgeItem && size !== 'card' && <Thermometer className={config.icon} style={{ color: '#0369a1' }} />}
        {hasSignature && <PenLine className={config.icon} style={{ color: '#15803d' }} />}
        
        {/* Preference icons - intuitive colors, always forced (no dark mode) */}
        {hasCallOnArrival && <Phone className={config.icon} style={{ color: '#ea580c' }} />}
        {hasRingBell && <Bell className={config.icon} style={{ color: '#16a34a' }} />}
        {hasDontRingBell && <BellOff className={config.icon} style={{ color: '#dc2626' }} />}
        {hasMailboxOk && <Mailbox className={config.icon} style={{ color: '#2563eb' }} />}
        {hasBackDoor && <DoorClosed className={config.icon} style={{ color: '#b45309' }} />}
        {hasAnyNotes && <StickyNote className={config.icon} style={{ color: '#7c3aed' }} />}
      </Badge>
      {showHelp &&
      <HelpTooltip
        title={HELP_CONTENT.specialSymbols.title}
        content={HELP_CONTENT.specialSymbols.content}
        size="sm" />

      }
    </div>);

}

/**
 * Helper function to check if a delivery has any special symbols
 * Useful for conditional rendering of containers
 */
export function hasSpecialSymbols(delivery, patient, isPickup = false, isInterStore = false) {
  if (!delivery) return false;

  const hasCOD = (delivery.cod_total_amount_required || 0) > 0;
  const isFirstDelivery = !isPickup && !isInterStore && !patientHasRecordedHistory(patient) && (delivery.first_delivery === true ||
    (patient && isFirstDeliveryPatient(patient)) ||
    delivery.delivery_notes?.toLowerCase().includes('first delivery') ||
    delivery.delivery_instructions?.toLowerCase().includes('first delivery'));
  const hasOversized = delivery.oversized === true;
  const hasDmrPickup = delivery.dmr_pickup === true;
  const hasSignature = !isPickup && !isInterStore && delivery.signature_needed === true;
  const hasFridgeItem = delivery.fridge_item === true;
  const hasCallOnArrival = !isPickup && !isInterStore && (delivery.call_upon_arrival || patient?.call_upon_arrival);
  const hasRingBell = !isPickup && !isInterStore && (delivery.ring_bell || patient?.ring_bell) && !(delivery.dont_ring_bell || patient?.dont_ring_bell);
  const hasDontRingBell = !isPickup && !isInterStore && (delivery.dont_ring_bell || patient?.dont_ring_bell);
  const hasMailboxOk = !isPickup && !isInterStore && (delivery.mailbox_ok || patient?.mailbox_ok);
  const hasBackDoor = !isPickup && !isInterStore && (delivery.back_door || patient?.back_door);
  const hasDriverNotes = !!delivery.delivery_notes;
  // Same rule as the badge itself (Dec 10 2026): a patient note lights the note symbol too.
  const hasPatientNotes = !isPickup && !isInterStore && !!String(patient?.notes || '').trim();

  return hasCOD || isFirstDelivery || hasOversized || hasDmrPickup || hasSignature || hasFridgeItem ||
  hasCallOnArrival || hasRingBell || hasDontRingBell || hasMailboxOk || hasBackDoor || hasDriverNotes || hasPatientNotes;
}

/**
 * Get special flags text only (for compact display)
 * Returns string like "$NOF S" or null if no flags
 */
export function getSpecialFlagsText(delivery, patient, isPickup = false) {
  if (!delivery || isPickup) return null;

  const parts = [];

  const hasCOD = (delivery.cod_total_amount_required || 0) > 0;
  const isFirstDelivery = !patientHasRecordedHistory(patient) && (delivery.first_delivery === true ||
  patient && isFirstDeliveryPatient(patient) ||
  delivery.delivery_notes?.toLowerCase().includes('first delivery') ||
  delivery.delivery_instructions?.toLowerCase().includes('first delivery'));
  const hasOversized = delivery.oversized === true;
  const hasDmrPickup = delivery.dmr_pickup === true;
  const hasSignature = delivery.signature_needed === true;

  if (hasCOD) parts.push('$');
  if (isFirstDelivery) parts.push('N');
  if (hasOversized) parts.push('O');
  if (hasDmrPickup) parts.push('D');
  if (hasSignature) parts.push('S');

  return parts.length > 0 ? parts.join(' ') : null;
}