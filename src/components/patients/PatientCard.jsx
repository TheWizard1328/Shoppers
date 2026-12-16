import React, { useMemo, useState, useEffect } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { isAppOwner, userHasRole, canEditPatientRecords } from "../utils/userRoles";
import {
  Phone,
  MapPin,
  Clock,
  StickyNote,
  Edit,
  Trash2,
  Plus,
  MoreVertical,
  RefreshCw,
  Info,
  Package,
  Calendar,
  TrendingUp,
  Bell,
  BellOff,
  Mailbox,
  Globe,
  LogIn,
  Hash,
  Loader2 } from
"lucide-react";
import { formatPhoneNumber } from "../utils/formatters";
import { formatAddressWithUnit } from '../utils/formatters';
import { format } from "date-fns";
import { activatePatientViewOverlay } from '../patient-portal/PatientViewOverlay';
import { subscribePatientHistoryBackfill } from '../utils/patientHistoryBackfill';

import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator } from
"@/components/ui/dropdown-menu";

// Helper to get recurring info from BOOLEAN FIELDS (not notes)
const getRecurringDisplay = (patient) => {
  if (!patient) return null;

  // Define day order and map once for consistent sorting
  const dayOrder = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const dayMap = { sun: 'Sun', mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat' };

  if (patient.recurring_daily) {
    return 'Daily';
  }

  // Check for bi-weekly FIRST (before general weekly check)
  if (patient.recurring_biweekly) {
    // Find which days are scheduled
    const weeklyDays = [];
    dayOrder.forEach((day) => {// Use ordered dayOrder for consistent sorting
      if (patient[`recurring_weekly_${day}`]) {
        weeklyDays.push(dayMap[day]);
      }
    });

    if (weeklyDays.length > 0) {
      return `Bi-Weekly (${weeklyDays.join(', ')})`;
    }
    return 'Bi-Weekly'; // If recurring_biweekly is true, but no specific days are checked
  }

  // Check for weekly x4
  if (patient.recurring_weekly_x4) {
    // Use recurring_weekly_x4_day if available
    if (patient.recurring_weekly_x4_day) {
      const day = dayMap[patient.recurring_weekly_x4_day] || patient.recurring_weekly_x4_day;
      return `Weekly x4 (${day})`;
    }

    // Fallback: Find which days are scheduled from boolean fields
    const weeklyDays = [];
    dayOrder.forEach((day) => {
      if (patient[`recurring_weekly_${day}`]) {
        weeklyDays.push(dayMap[day]);
      }
    });

    if (weeklyDays.length > 0) {
      return `Weekly x4 (${weeklyDays.join(', ')})`;
    }
    return 'Weekly x4';
  }

  // Now check for general weekly patterns (only if NOT bi-weekly or weekly x4 and there are weekly days)
  const weeklyDays = [];
  dayOrder.forEach((day) => {// Use ordered dayOrder for consistent sorting
    if (patient[`recurring_weekly_${day}`]) {
      weeklyDays.push(dayMap[day]);
    }
  });

  if (weeklyDays.length > 0) {
    return `Weekly (${weeklyDays.join(', ')})`;
  }

  if (patient.recurring_bimonthly) {// Added this new condition
    return 'Bi-Monthly';
  }

  if (patient.recurring_monthly) {
    return 'Monthly';
  }

  return null;
};

export default function PatientCard({
  patient,
  store,
  onEdit,
  onDelete,
  onCreateDelivery,
  drivers = [],
  allPatients = [],
  allDeliveries = [],
  onSelect,
  isSelected = false,
  showStoreBadge = true,
  displayPriority,
  todayDelivery,
  onStatusToggle,
  currentUser
}) {

  const [isBackfilling, setIsBackfilling] = useState(false);

  useEffect(() => {
    return subscribePatientHistoryBackfill((inFlightId, queuedIds) => {
      setIsBackfilling(inFlightId === patient?.id || (Array.isArray(queuedIds) && queuedIds.includes(patient?.id)));
    });
  }, [patient?.id]);

  const handleEdit = (e) => {
    e.stopPropagation();
    if (isBackfilling) return;
    onEdit?.(patient);
  };

  const handleDelete = (e) => {
    e.stopPropagation();
    if (window.confirm(`Are you sure you want to delete ${patient.full_name}? This cannot be undone.`)) {
      onDelete?.(patient);
    }
  };

  const handleCreateDelivery = (e) => {
    e.stopPropagation();
    onCreateDelivery?.(patient);
  };

  const displayAddress = formatAddressWithUnit(patient?.address || "", patient?.unit_number || "");

  const deliveryPreferences = patient.delivery_preferences ?
  patient.delivery_preferences.split(',').map((p) => p.trim()).filter((p) => p !== '') :
  [];

  const recurringText = useMemo(() => getRecurringDisplay(patient), [patient]);
  const deliveryBadgeMap = useMemo(() => ({
    pending: { label: 'Pending', style: { background: 'var(--bg-slate-100)', color: 'var(--text-slate-700)' } },
    picked_up: { label: 'In Transit', style: { background: '#dbeafe', color: '#1d4ed8' } },
    in_transit: { label: 'In Transit', style: { background: '#dbeafe', color: '#1d4ed8' } },
    completed: { label: 'Completed', style: { background: '#d1fae5', color: '#065f46' } },
    failed: { label: 'Failed', style: { background: '#fee2e2', color: '#991b1b' } }
  }), []);
  const patientDeliveriesForDate = useMemo(() => {
    if (!patient?.id || !todayDelivery?.delivery_date) return [];
    return (allDeliveries || []).
    filter((delivery) => delivery?.patient_id === patient.id && delivery?.delivery_date === todayDelivery.delivery_date).
    sort((a, b) => {
      const stopA = Number(a?.stop_order || 0);
      const stopB = Number(b?.stop_order || 0);
      if (stopA !== stopB) return stopA - stopB;
      return String(a?.id || '').localeCompare(String(b?.id || ''));
    });
  }, [allDeliveries, patient?.id, todayDelivery?.delivery_date]);
  const deliveryBadges = useMemo(() => {
    const deliveriesToShow = patientDeliveriesForDate.length > 1 ? patientDeliveriesForDate : todayDelivery ? [todayDelivery] : [];
    return deliveriesToShow.map((delivery, index) => {
      const config = deliveryBadgeMap[delivery?.status] || { label: 'On Route', style: { background: 'var(--bg-slate-100)', color: 'var(--text-slate-700)' } };
      const stopNumber = delivery?.stop_order ? ` #${delivery.stop_order}` : '';
      return {
        key: delivery?.id || `${delivery?.status || 'delivery'}-${index}`,
        label: deliveriesToShow.length > 1 ? `${config.label}${stopNumber}` : config.label,
        style: config.style
      };
    });
  }, [deliveryBadgeMap, patientDeliveriesForDate, todayDelivery]);

  return (
    <Card
      className={`overflow-hidden transition-all duration-200 hover:shadow-lg cursor-pointer h-full flex flex-col ${
      patient.status === 'inactive' ?
      'border-2 border-red-500 hover:border-red-600' :
      showStoreBadge && store?.color ?
      `border-2 hover:border-opacity-80` :
      'hover:border-emerald-400'} ${
      isSelected ? 'ring-2 ring-emerald-500 border-emerald-500' : ''} text-body bg-surface`}
      style={{ borderColor: patient.status !== 'inactive' && showStoreBadge && store?.color ? store.color : 'var(--border-slate-200)' }}
      onClick={() => onSelect?.(patient)}>

      <CardContent className="py-3 px-3 flex flex-col flex-1">
        <div className="flex justify-between items-start mb-2">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-1 min-w-0">
              <h3 className="font-semibold text-base truncate text-body">
                {patient.full_name}{patient.care_pros && patient.cp_name ? ` (${patient.cp_name})` : ''}
              </h3>
              {store && showStoreBadge &&
              <Badge style={{ backgroundColor: store.color, color: 'white' }} className="bg-primary text-primary-foreground px-2.5 py-0.5 text-xs font-semibold rounded-[10px] inline-flex items-center border transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 border-transparent shadow hover:bg-primary/80">
                  {store.abbreviation || store.name}
                </Badge>
              }
            </div>
            {deliveryBadges.length > 0 &&
            <div className="flex items-center gap-2 mb-1 flex-wrap">
                {deliveryBadges.map((badge) =>
              <Badge key={badge.key} style={badge.style}>
                    {badge.label}
                  </Badge>
              )}
              </div>
            }
            <p className="text-sm text-label">{displayAddress}</p>
            {patient.phone && <p className="text-sm text-soft">{formatPhoneNumber(patient.phone)}</p>}
            {patient.distance_from_store && store || patient.call_upon_arrival || patient.ring_bell || patient.dont_ring_bell || patient.mailbox_ok ?
            <div className="flex items-center gap-2 mt-1">
                {patient.distance_from_store && store &&
              <span className="text-xs text-soft">
                  {patient.distance_from_store.toFixed(1)} km
                </span>
              }
                {/* Delivery Preferences Icons Badge */}
                {(patient.call_upon_arrival || patient.ring_bell || patient.dont_ring_bell || patient.mailbox_ok) &&
              <Badge
                variant="secondary"
                className="bg-slate-300 text-white text-sm font-bold rounded-full inline-flex items-center gap-0.5 px-1.5 py-0.5">
                    {patient.call_upon_arrival &&
                <Phone className="w-3 h-3 text-amber-600" />
                }
                    {patient.ring_bell && !patient.dont_ring_bell &&
                <Bell className="w-3 h-3 text-emerald-600" />
                }
                    {patient.dont_ring_bell &&
                <BellOff className="w-3 h-3 text-red-600" />
                }
                    {patient.mailbox_ok &&
                <Mailbox className="w-3 h-3 text-blue-600" />
                }
                  </Badge>
              }
              </div> :
            null
            }
          </div>

          <div className="flex flex-col items-center ml-2">
            {/* OWNER DIRECTIVE (Dec 15 2026): "only the Dispatchers and App Owner
                should have access to edit patient records." The pencil is the
                Patients page edit entry, so it renders for exactly that set. */}
            {canEditPatientRecords(currentUser) &&
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 hover:text-slate-600 dark:text-slate-400 dark:hover:text-slate-300"
              style={{ color: 'var(--text-slate-400)' }}
              onClick={handleEdit}
              disabled={isBackfilling}
              title={isBackfilling ? 'Updating delivery history…' : 'Edit Patient'}>

              {isBackfilling ? <Loader2 className="w-4 h-4 animate-spin text-label" /> : <Edit className="w-4 h-4" />}
            </Button>
            }
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 text-emerald-500 hover:text-emerald-700"
              onClick={handleCreateDelivery}
              title="Add to Route">

              <Plus className="w-4 h-4" />
            </Button>
            {isAppOwner(currentUser) &&
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 text-red-400 hover:text-red-600"
              onClick={handleDelete}
              title="Delete Patient">

              <Trash2 className="w-4 h-4" />
            </Button>
            }
            {isAppOwner(currentUser) &&
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 text-blue-400 hover:text-blue-600"
              onClick={(e) => {
                e.stopPropagation();
                activatePatientViewOverlay(patient);
              }}
              title="Open Patient Portal">

              <Globe className="w-4 h-4" />
            </Button>
            }
          </div>
        </div>

        {/* Portal Login Badges — admin only */}
        {userHasRole(currentUser, 'admin') && (patient.last_login_date || patient.portal_login_count > 0) &&
        <div className="flex gap-2 mt-2 flex-wrap">
            {patient.last_login_date ?
            (() => {
              const loginDate = new Date(patient.last_login_date);
              const now = new Date();
              const diffMs = now - loginDate;
              const diffMins = Math.floor(diffMs / 60000);
              const diffHrs = Math.floor(diffMs / 3600000);
              const diffDays = Math.floor(diffMs / 86400000);
              const isRecent = diffMins < 60;
              let label;
              if (diffMins < 2) label = 'Logged In';
              else if (diffMins < 60) label = `${diffMins}m ago`;
              else if (diffHrs < 24) label = `${diffHrs}h ago`;
              else if (diffDays === 1) label = 'Yesterday';
              else label = loginDate.toLocaleDateString('en-CA', { month: 'short', day: 'numeric' });
              return (
                <Badge
                  className={`text-xs ${isRecent ? 'bg-green-100 text-green-800 border-green-300' : 'bg-blue-50 dark:bg-blue-950 text-blue-700 border-blue-200'}`}
                  variant="outline">
                  <LogIn className="w-3 h-3 mr-1" />
                  {label}
                </Badge>);
            })() :
            null
            }
            {(patient.portal_login_count > 0) &&
            <Badge variant="outline" className="text-xs bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-300 dark:border-slate-600">
                <Hash className="w-3 h-3 mr-1" />
                {patient.portal_login_count} login{patient.portal_login_count !== 1 ? 's' : ''}
              </Badge>
            }
          </div>
        }

        {/* Quick Info Icons (Badges) */}
        <div className="flex gap-2 mt-3 flex-wrap">
          {(patient.time_window_start || patient.time_window_end) &&
          <Badge variant="outline" className="text-xs text-body-2" style={{ background: 'var(--bg-slate-100)', borderColor: 'var(--border-slate-300)' }}>
              <Clock className="w-4 h-3 mr-1" />
              {patient.time_window_start || '...'}-{patient.time_window_end || '...'}
            </Badge>
          }
          {recurringText &&
          <Badge variant="outline" className="text-xs text-body-2" style={{ background: 'var(--bg-slate-100)', borderColor: 'var(--border-slate-300)' }}>
              <RefreshCw className="w-4 h-3 mr-1" />
              {recurringText}
            </Badge>
          }
          {deliveryPreferences.length > 0 &&
          <Badge variant="outline" className="text-xs text-body-2" style={{ background: 'var(--bg-slate-100)', borderColor: 'var(--border-slate-300)' }}>
              <Info className="w-4 h-3 mr-1" />
              {deliveryPreferences.join(', ')}
            </Badge>
          }
        </div>

        {/* Patient Notes + Last Delivered — anchored to the bottom of the card */}
        <div className="mt-auto">
          {patient.notes &&
          <div className="pt-3" style={{ borderTop: '1px solid var(--border-slate-100)' }}>
            <div className="text-xs font-semibold mb-1 flex items-center gap-1 text-soft">
              <StickyNote className="w-3 h-3" />
              Notes:
            </div>
            <div className="text-xs p-2 rounded text-body-2" style={{ background: 'var(--bg-slate-50)' }}>
              {patient.notes.split('\n').map((line, i) =>
            <div key={i}>{line}</div>
            )}
            </div>
          </div>
          }

          {/* Bottom row — Last Delivered date on the left, INACTIVE in the bottom
              right corner (owner request Dec 11 2026: the badge used to sit up
              beside the name, which pushed the address down and read like a
              delivery badge). The row still renders when there is no LD date but
              the patient is inactive, so the badge keeps its corner. */}
          {(() => {
            const ldDate = patient.delivery_history?.[0]?.delivery_date || patient.last_delivery_date;
            const isInactive = patient.status === 'inactive';
            let label = null;
            if (ldDate) {
              try {
                label = format(new Date(ldDate + 'T00:00:00'), 'MMM d, yyyy');
              } catch {
                label = String(ldDate);
              }
            }
            if (!label && !isInactive) return null;
            return (
              <div className="pt-3 flex items-center justify-between gap-2" style={{ borderTop: '1px solid var(--border-slate-100)' }}>
                {label ?
                <Badge variant="outline" className="text-xs text-body-2" style={{ background: 'var(--bg-slate-100)', borderColor: 'var(--border-slate-300)' }}>
                  <Calendar className="w-3.5 h-3 mr-1" />
                  LD: {label}
                </Badge> :
                <span />}
                {isInactive &&
                <Badge className="bg-red-500 text-white border border-red-600 ml-auto">INACTIVE</Badge>
                }
              </div>
            );
          })()}
        </div>
      </CardContent>
    </Card>);

}