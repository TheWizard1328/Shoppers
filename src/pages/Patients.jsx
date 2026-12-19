import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useDevice } from '@/components/utils/DeviceContext';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { base44 } from '@/api/base44Client';
import { useCompanyStoreScope, filterRowsByCompany, getEffectiveCompanyIds } from '@/components/utils/companyScope';
import CompanyFilterSelect from '@/components/common/CompanyFilterSelect';
import { useGlobalFilters } from '../components/utils/globalFilters';
import { getEffectiveUser } from "../components/utils/auth";
import { userHasRole, isAppOwner, canEditPatientRecords } from '../components/utils/userRoles';
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { subscribePatientsRealtime } from '../components/patients/patientsRealtimeHelper';
import { createPageUrl } from "@/utils";
import { getStoreColor, hexToRgba } from "@/components/utils/colorGenerator";
import { getLastDeliveryDate } from '@/components/utils/patientHistoryUtils';
import {
  Search,
  Plus,
  Users,
  Upload,
  X,
  UserPlus,
  Filter,
  User as UserIcon,
  Loader2,
  Calendar as CalendarIcon,
  Clock } from
"lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { AnimatePresence, motion } from "framer-motion";
import { format, addDays, differenceInCalendarDays, getDay, isSameDay, startOfWeek, addWeeks, addMonths, subWeeks, subMonths } from "date-fns";

import PatientCard from "../components/patients/PatientCard";
import PatientForm from "../components/patients/PatientForm";
import PatientDetails from "../components/patients/PatientDetails";
import PatientHistoryPanel from "../components/dashboard/PatientHistoryPanel";

import DeliveryForm from "../components/deliveries/DeliveryForm";
import { getData, invalidate } from "../components/utils/dataManager";
import { sortStores, sortUsers, sortCities } from "../components/utils/sorting";
import { getDriverDisplayName, mergeUsersWithAppUsers } from '../components/utils/driverUtils';
import { formatPhoneNumber } from '../components/utils/phoneFormatter';
import { ResizableDivider } from '../components/ui/resizable-divider';
import { useAppData } from '../components/utils/AppDataContext';
import { patientMatchesSearch } from '../components/utils/careProSearchHelper';

import SmartRefreshIndicator from '../components/layout/SmartRefreshIndicator';
import { refreshPatientsForStores, publishRefreshedPatients, refreshDriverNamesFromIdb, mergeDriverNames } from '../components/patients/patientStoreRefresh';
// Helper function to calculate distance between two coordinates (in kilometers)
// Consolidated into geoUtils (Sep 6 2026) — km, no input guards (previous semantics).

// Helper function to parse address and notes for unit number
const parseAddressAndUnit = (address, notes) => {
  let cleanedAddress = address ? String(address).trim() : null;
  let cleanedNotes = notes ? String(notes).trim() : null;
  let unitNumber = null;

  // Prioritize finding unit in address
  if (cleanedAddress) {
    // Regex to find common unit patterns: #123, Unit 123, Apt 123, Suite 123, Ste 123
    const unitRegex = /(?:#|unit|apt|apartment|suite|ste)\s*(\w+)/i;
    const match = cleanedAddress.match(unitRegex);

    if (match && match[1]) {
      unitNumber = match[1].trim();
      // Remove the matched unit part from the address
      cleanedAddress = cleanedAddress.replace(unitRegex, '').trim();
    }
  }

  // If not found in address, try notes
  if (!unitNumber && cleanedNotes) {
    const unitRegex = /(?:#|unit|apt|apartment|suite|ste)\s*(\w+)/i;
    const match = cleanedNotes.match(unitRegex);
    if (match && match[1]) {
      unitNumber = match[1].trim();
      // Remove the matched unit part from the notes
      cleanedNotes = cleanedNotes.replace(unitRegex, '').trim();
    }
  }

  // Further clean up: remove extra spaces, trailing punctuation
  if (cleanedAddress) {
    cleanedAddress = cleanedAddress.replace(/\s\s+/g, ' ').replace(/[,;.]\s*$/, '').trim();
  }
  if (cleanedNotes) {
    cleanedNotes = cleanedNotes.replace(/\s\s+/g, ' ').replace(/[,;.]\s*$/, '').trim();
  }

  return { cleanedAddress, cleanedNotes, unitNumber };
};

// --- ADVANCED PATIENT SORTING LOGIC ---

// Helper to parse keywords from notes (now unused, but kept for context if needed in other files)
const parseSortingKeywords = (notes) => {
  if (!notes) return null;
  const notesLower = notes.toLowerCase();

  // Check for Daily
  const dailyMatch = notesLower.match(/daily/);
  if (dailyMatch) return { type: 'daily' };

  // Check for Weekly patterns
  const weeklyXMatch = notesLower.match(/weekly\s*x\s*(\d+)/);
  if (weeklyXMatch) {
    const weeks = parseInt(weeklyXMatch[1], 10);
    return { type: 'multi-weekly', weeks };
  }

  const weeklyMatch = notesLower.match(/weekly(?:\s*\((.*?)\))?/);
  if (weeklyMatch) {
    const dayStr = weeklyMatch[1] || '';
    const days = dayStr.split(',').map((d) => d.trim().slice(0, 3).toLowerCase()).filter((d) => d);
    return { type: 'weekly', days };
  }

  // Check for Bi-Weekly
  const biWeeklyMatch = notesLower.match(/bi-weekly/);
  if (biWeeklyMatch) return { type: 'multi-weekly', weeks: 2 };

  // Check for Monthly
  const monthlyMatch = notesLower.match(/monthly/);
  if (monthlyMatch) return { type: 'monthly' };

  return null;
};

// Helper to check recurring status from BOOLEAN FIELDS (not notes)
const getRecurringInfo = (patient) => {
  if (!patient) return null;

  // Check boolean fields for recurring patterns
  if (patient.recurring_daily) {
    return { type: 'daily' };
  }

  // Check for weekly patterns
  const weeklyDays = [];
  const dayMap = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']; // Adjusted to match typical 'getDay' order if needed, but here it's about checking boolean fields
  dayMap.forEach((day) => {
    if (patient[`recurring_weekly_${day}`]) {
      weeklyDays.push(day);
    }
  });

  if (weeklyDays.length > 0) {
    return { type: 'weekly', days: weeklyDays };
  }

  if (patient.recurring_biweekly) {
    return { type: 'multi-weekly', weeks: 2 };
  }

  if (patient.recurring_weekly_x4) {
    return { type: 'multi-weekly', weeks: 4 };
  }

  if (patient.recurring_bimonthly) {
    return { type: 'bi-monthly' };
  }

  if (patient.recurring_monthly) {
    return { type: 'monthly' };
  }

  return null;
};

// Get days since last delivery, accounting for null dates
const getDaysSinceLastDelivery = (lastDeliveryDate, today) => {
  if (!lastDeliveryDate) return 99999; // Very high number for no delivery, distinguish from "over 90 days"
  try {
    return differenceInCalendarDays(today, new Date(lastDeliveryDate));
  } catch (e) {
    console.error("Error parsing last_delivery_date:", lastDeliveryDate, e);
    return 99999;
  }
};

// Helper to get an overall priority value for recurring patterns
const getPatientRecurringPriorityValue = (recurringInfo) => {
  if (!recurringInfo) return 999; // Non-recurring gets lowest priority
  switch (recurringInfo.type) {
    case 'daily':
      return 1;
    case 'weekly':
      return 2;
    case 'multi-weekly':
      // Differentiate bi-weekly and weekly x4
      if (recurringInfo.weeks === 2) return 3; // Bi-weekly
      if (recurringInfo.weeks === 4) return 4; // Weekly x4
      return 998; // Fallback for other multi-weekly with specific "weeks" that should still be higher than monthly/bimonthly if present.
    case 'monthly':
      return 5;
    case 'bi-monthly':
      return 6;
    default:
      return 999;
  }
};

// Helper to build day order starting from today's day of week
const getDayOrderFromToday = () => {
  const allDays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const todayIndex = getDay(new Date()); // 0 = Sunday, 1 = Monday, etc.
  // Rotate array so today is first
  return [...allDays.slice(todayIndex), ...allDays.slice(0, todayIndex)];
};

// Main sorting function - matches projection engine logic
const sortPatients = (patients) => {
  const today = new Date();
  const dayMapForGetDay = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const hasSelectedDateDeliveries = patients.some((p) => p.todayDelivery),getSelectedDateDeliveryPriority = (d) => d?.status === 'in_transit' ? 0 : d?.status === 'pending' ? 1 : ['completed', 'failed'].includes(d?.status) ? 2 : 3;
  const dayOrderFromToday = getDayOrderFromToday();

  return [...patients].sort((a, b) => {
    if (hasSelectedDateDeliveries) {
      const aRoute = a.todayDelivery,bRoute = b.todayDelivery;
      if (aRoute && bRoute) {
        const routeDiff = getSelectedDateDeliveryPriority(aRoute) - getSelectedDateDeliveryPriority(bRoute) || (aRoute.stop_order || Infinity) - (bRoute.stop_order || Infinity);
        if (routeDiff) return routeDiff;
      } else if (aRoute || bRoute) return aRoute ? -1 : 1;
    }

    // PRIORITY 2: Patients with exclusion keywords to bottom
    if (a.displayPriority === 'excluded' && b.displayPriority !== 'excluded') return 1;
    if (a.displayPriority !== 'excluded' && b.displayPriority === 'excluded') return -1;

    // PRIORITY 3: Inactive patients to bottom
    if (a.status === 'inactive' && b.status !== 'inactive') return 1;
    if (a.status !== 'inactive' && b.status === 'inactive') return -1;

    // Get recurring info for both
    const aRecurring = getRecurringInfo(a);
    const bRecurring = getRecurringInfo(b);
    const aDaysSince = getDaysSinceLastDelivery(getLastDeliveryDate(a), today);
    const bDaysSince = getDaysSinceLastDelivery(getLastDeliveryDate(b), today);

    // PRIORITY 4: Recurring patients come before non-recurring
    const aHasRecurring = aRecurring !== null;
    const bHasRecurring = bRecurring !== null;

    if (aHasRecurring && !bHasRecurring) return -1;
    if (!aHasRecurring && bHasRecurring) return 1;

    // PRIORITY 5: Among recurring patients, sort by pattern priority and day of week from today
    if (aHasRecurring && bHasRecurring) {
      // Sort by recurring pattern priority (daily → weekly → bi-weekly → weekly x4 → monthly → bi-monthly)
      const aRecurringPriority = getPatientRecurringPriorityValue(aRecurring);
      const bRecurringPriority = getPatientRecurringPriorityValue(bRecurring);

      if (aRecurringPriority !== bRecurringPriority) {
        return aRecurringPriority - bRecurringPriority;
      }

      // Same recurring type - sort by day of week (starting from today)
      if (aRecurring.type === 'weekly' && bRecurring.type === 'weekly') {
        // Find the nearest scheduled day for each (from today's perspective)
        const aNearestDayIndex = aRecurring.days && aRecurring.days.length > 0 ?
        Math.min(...aRecurring.days.map((day) => dayOrderFromToday.indexOf(day)).filter((i) => i >= 0)) :
        Infinity;
        const bNearestDayIndex = bRecurring.days && bRecurring.days.length > 0 ?
        Math.min(...bRecurring.days.map((day) => dayOrderFromToday.indexOf(day)).filter((i) => i >= 0)) :
        Infinity;

        if (aNearestDayIndex !== bNearestDayIndex) {
          return aNearestDayIndex - bNearestDayIndex;
        }
      }

      // Handle multi-weekly patterns (bi-weekly, weekly x4)
      if (aRecurring.type === 'multi-weekly' && bRecurring.type === 'multi-weekly') {
        const aWeeks = aRecurring.weeks || 2;
        const bWeeks = bRecurring.weeks || 2;

        if (aWeeks !== bWeeks) {
          return aWeeks - bWeeks;
        }

        // Find scheduled days
        let aScheduledDays = [];
        let bScheduledDays = [];
        dayMapForGetDay.forEach((day) => {
          if (a[`recurring_weekly_${day}`]) aScheduledDays.push(day);
          if (b[`recurring_weekly_${day}`]) bScheduledDays.push(day);
        });

        const aNearestDayIndex = aScheduledDays.length > 0 ?
        Math.min(...aScheduledDays.map((day) => dayOrderFromToday.indexOf(day)).filter((i) => i >= 0)) :
        Infinity;
        const bNearestDayIndex = bScheduledDays.length > 0 ?
        Math.min(...bScheduledDays.map((day) => dayOrderFromToday.indexOf(day)).filter((i) => i >= 0)) :
        Infinity;

        if (aNearestDayIndex !== bNearestDayIndex) {
          return aNearestDayIndex - bNearestDayIndex;
        }
      }

      // Within same recurring type and day, sort by most recent delivery (most recent first)
      if (aDaysSince !== bDaysSince) {
        return aDaysSince - bDaysSince; // Lower days since = more recent = comes first
      }
    }

    // PRIORITY 6: Non-recurring patients - sort by most recent delivery first
    if (!aHasRecurring && !bHasRecurring) {
      // Patients with no delivery date go to bottom
      const aHasDate = getLastDeliveryDate(a);
      const bHasDate = getLastDeliveryDate(b);

      if (!aHasDate && !bHasDate) {
        return (a.full_name || '').localeCompare(b.full_name || '');
      }
      if (!aHasDate) return 1;
      if (!bHasDate) return -1;

      // Sort by most recent delivery first
      if (aDaysSince !== bDaysSince) {
        return aDaysSince - bDaysSince;
      }
    }

    // PRIORITY 7: Sort by distance from store
    const aDistance = a.distance_from_store || Infinity;
    const bDistance = b.distance_from_store || Infinity;

    if (aDistance !== bDistance) {
      return aDistance - bDistance;
    }

    // PRIORITY 8: Final tiebreaker - alphabetically by name
    return (a.full_name || '').localeCompare(b.full_name || '');
  });
};

// Helper function to determine the primary app role for a user
const getPrimaryRole = (user) => {
  if (!user || !user.app_roles || user.app_roles.length === 0) {
    return 'guest';
  }
  if (user.app_roles.includes('admin')) {
    return 'admin';
  }
  if (user.app_roles.includes('dispatcher')) {
    return 'dispatcher';
  }
  if (user.app_roles.includes('driver')) {
    return 'driver';
  }
  return 'guest'; // Fallback for any other roles not explicitly checked
};

// Store Overview Component
import StoreOverview from '../components/patients/StoreOverview';
import { calculateDistanceKm as calculateDistance } from '@/components/utils/geoUtils';

export default function Patients() {
  const location = useLocation();
  const navigate = useNavigate();

  // Get data from AppDataContext for real-time updates
  const {
    deliveries: contextDeliveries = [],
    patients: contextPatients = [],
    stores: contextStores = [],
    drivers: contextDrivers = [],
    users: contextUsers = [],
    appUsers: contextAppUsers = [],
    cities: contextCities = [],
    isDataLoaded: contextDataLoaded
  } = useAppData();const { selectedDate, setSelectedDate } = useGlobalFilters();

  const [allPatients, setAllPatients] = useState([]);
  const [deliveries, setDeliveries] = useState([]);
  const [stores, setStores] = useState([]);
  const [drivers, setDrivers] = useState([]);
  const [allUsers, setAllUsers] = useState([]);
  const [currentUser, setCurrentUser] = useState(undefined); // Use undefined to distinguish from null (no user)
  // ── COMPANY SCOPE (owner report Dec 19 2026) ──────────────────────────────
  // "Patients(Store Overview), Patients(Patient Database)" were listing every
  // company: Store Overview built its store list from the whole city for admins,
  // and both companies' stores sit in the same city. Declared here (not lower in
  // the body) because the Store Overview memo below reads it.
  const { storeIds: companyStoreIds, companyIds: activeCompanyIds } = useCompanyStoreScope();
  const companyStoreSet = companyStoreIds && companyStoreIds.size > 0 ? companyStoreIds : null;
  const [isLoading, setIsLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState("");
  const [storeFilter, setStoreFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [showPatientForm, setShowPatientForm] = useState(false);
  const [selectedPatient, setSelectedPatient] = useState(null);
  const [editingPatient, setEditingPatient] = useState(null);
  const [hasAccess, setHasAccess] = useState(false); // Default to false
  const [showPatientImport, setShowPatientImport] = useState(false);
  const [showDeliveryForm, setShowDeliveryForm] = useState(false);
  const [patientForNewDelivery, setPatientForNewDelivery] = useState(null);
  const [editingDeliveryId, setEditingDeliveryId] = useState(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [importStats, setImportStats] = useState(null);
  const [importInProgress, setImportInProgress] = useState(false);

  // NEW: State for patient form callback
  const [patientFormCallback, setPatientFormCallback] = useState(null);
  const [patientFormMode, setPatientFormMode] = useState(null);

  const [cities, setCities] = useState([]);
  const [selectedCityId, setSelectedCityId] = useState("all");

  // Unfiltered deliveries for patient history (all drivers)
  const [allDriverDeliveries, setAllDriverDeliveries] = useState([]);

  // Calendar dropdown state
  const [isCalendarOpen, setIsCalendarOpen] = useState(false);
  const [calendarMonth, setCalendarMonth] = useState(new Date());
  // PATIENT DATABASE CALENDAR DOTS (owner request Nov 13 2026): the month grid
  // carries the same blue/green/red dots as the Dashboard calendar. In-memory
  // deliveries only hold the selected date, so the visible month's per-date
  // flags come straight from the offline DB (one index-cursor pass).
  const [patientCalendarBaseFlags, setPatientCalendarBaseFlags] = useState({});
  // Selected-date delivery slice pulled from IDB, so the CARDS reflect the
  // statuses of whatever date is picked (server-cached arrays can miss a day).
  const [idbDateDeliveries, setIdbDateDeliveries] = useState([]);

  // Add state for right panel width
  const [rightPanelWidth, setRightPanelWidth] = useState(() => {
    const saved = localStorage.getItem('rxdeliver_patients_panel_width');
    return saved ? parseInt(saved, 10) : 440;
  });

  // Add state for header container width tracking
  const [headerElement, setHeaderElement] = useState(null);
  const headerRef = useCallback((node) => {
    if (node !== null) {
      setHeaderElement(node);
    }
  }, []);
  const [headerWidth, setHeaderWidth] = useState(0);
  const [useCompactLayout, setUseCompactLayout] = useState(false);

  // Device detection
  const { isMobile, deviceType: patientsDeviceType } = useDevice();
  // log on mount only
  React.useEffect(() => {
    console.log(`[Patients - isMobile] deviceType: ${patientsDeviceType}, isMobile: ${isMobile}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ALL HOOKS MUST BE CALLED HERE - BEFORE ANY EARLY RETURNS

  // ── CROSS-DEVICE PATIENT DELETE (owner report Nov 24 2026) ────────────
  // Deleting a patient on one device must drop it here, on Store Overview and
  // in the Patient Database, without a reload. The websocket path already
  // clears IndexedDB, but a delete that lands while this page holds a stale
  // context/IDB snapshot could still be merged back in by a later
  // patientsUpdated. A tombstone set makes the delete stick for this session,
  // and the realtime event is handled directly as well as through the
  // subscription below so the page never depends on a single path.
  const deletedPatientIdsRef = useRef(new Set());

  const pruneDeletedPatients = useCallback((ids) => {
    const list = (ids || []).filter(Boolean);
    if (list.length === 0) return;
    list.forEach((id) => deletedPatientIdsRef.current.add(id));
    setAllPatients((prev) => prev.filter((p) => !deletedPatientIdsRef.current.has(p?.id)));
    setSelectedPatient((prev) => (prev && deletedPatientIdsRef.current.has(prev.id) ? null : prev));
    window.dispatchEvent(new CustomEvent('patientsDeleted', { detail: { deletedIds: list } }));
  }, []);

  useEffect(() => {
    if (!hasAccess || typeof window === 'undefined') return undefined;

    const onRealtimePatient = (e) => {
      const detail = e?.detail || {};
      if (detail.type !== 'delete') return;
      const deletedId = detail.id || detail.data?.id;
      if (deletedId) pruneDeletedPatients([deletedId]);
    };
    const onPatientsUpdated = (e) => {
      const deletedIds = e?.detail?.deletedIds;
      if (Array.isArray(deletedIds) && deletedIds.length > 0) pruneDeletedPatients(deletedIds);
    };

    window.addEventListener('realtimeUpdate_Patient', onRealtimePatient);
    window.addEventListener('patientsUpdated', onPatientsUpdated);
    return () => {
      window.removeEventListener('realtimeUpdate_Patient', onRealtimePatient);
      window.removeEventListener('patientsUpdated', onPatientsUpdated);
    };
  }, [hasAccess, pruneDeletedPatients]);

  // Sync context data to local state for real-time updates
  useEffect(() => {
    if (contextDataLoaded) {
      console.log("🔄 [Patients] Syncing data from AppDataContext");
      console.log(`   contextUsers.length: ${contextUsers.length}, contextAppUsers.length: ${contextAppUsers.length}`);
      console.log(`   contextCities.length: ${contextCities.length}`);

      // Always sync when context updates — minus anything another device has
      // already deleted (see the tombstone listener below).
      setAllPatients((contextPatients || []).filter((p) => p && !deletedPatientIdsRef.current.has(p.id)));
      setDeliveries(contextDeliveries);
      // COMPANY SCOPE (owner report Dec 15 2026: "On the Patients page he is seeing
      // the My Store from Wizard Worxx"). The context list is company-scoped, but a
      // stale context (or a first paint before the scope resolves) could still hand
      // this page another company's store, so the store cards and the store filter
      // are gated here too.
      setStores(filterRowsByCompany(contextStores || [], getEffectiveCompanyIds()));
      setDrivers(contextDrivers);
      setCities(contextCities); // CRITICAL: Get cities from Layout via context

      // CRITICAL FIX: Use contextUsers if available, otherwise fall back to contextAppUsers
      const finalUsers = contextUsers.length > 0 ? contextUsers : contextAppUsers;
      console.log(`   Setting allUsers to: ${finalUsers.length} users`);
      setAllUsers(finalUsers);

      // Force refresh of import stats display when data changes

    }
  }, [contextDataLoaded, contextPatients, contextDeliveries, contextStores, contextDrivers, contextUsers, contextAppUsers, contextCities]);

  // Fetch ALL deliveries (unfiltered by driver) for patient history calendar
  useEffect(() => {
    const fetchAllDeliveries = async () => {
      if (!hasAccess || !contextDataLoaded) return;

      try {
        const allDeliveries = await getData('Delivery', '-delivery_date');
        setAllDriverDeliveries(allDeliveries || []);
      } catch (error) {
        console.error('[Patients] Error fetching all deliveries:', error);
      }
    };

    fetchAllDeliveries();
  }, [hasAccess, contextDataLoaded]);

  useEffect(() => {
    if (!hasAccess) return;

    return subscribePatientsRealtime({
      onPatientChange: (event) => {
        if (event.type === 'create') {
          setAllPatients((prev) => prev.some((patient) => patient?.id === event.id) ? prev : [...prev, event.data]);
        } else if (event.type === 'update') {
          setAllPatients((prev) => prev.map((patient) => patient?.id === event.id ? { ...patient, ...event.data } : patient));
          setSelectedPatient((prev) => prev?.id === event.id ? { ...prev, ...event.data } : prev);
        } else if (event.type === 'delete') {
          pruneDeletedPatients([event.id]);
        }
      },
      onDeliveryChange: (event) => {
        if (event.type === 'create') {
          setDeliveries((prev) => prev.some((delivery) => delivery?.id === event.id) ? prev : [...prev, event.data]);
          setAllDriverDeliveries((prev) => prev.some((delivery) => delivery?.id === event.id) ? prev : [...prev, event.data]);
        } else if (event.type === 'update') {
          setDeliveries((prev) => prev.map((delivery) => delivery?.id === event.id ? { ...delivery, ...event.data } : delivery));
          setAllDriverDeliveries((prev) => prev.map((delivery) => delivery?.id === event.id ? { ...delivery, ...event.data } : delivery));
        } else if (event.type === 'delete') {
          setDeliveries((prev) => prev.filter((delivery) => delivery?.id !== event.id));
          setAllDriverDeliveries((prev) => prev.filter((delivery) => delivery?.id !== event.id));
        }
      }
    });
  }, [hasAccess]);

  // Wrapped functions in useCallback for stability and to prevent unnecessary re-renders
  // CRITICAL: Use allDriverDeliveries (unfiltered) to show patient's full delivery history
  const getPatientDeliveries = useCallback((patientId) => {
    return allDriverDeliveries.filter((d) => d.patient_id === patientId);
  }, [allDriverDeliveries]);

  const getDeliveryStats = useCallback((patientId) => {
    // This function calculates stats based on the currently loaded 'deliveries' state.
    // It is triggered on every re-render, ensuring counts are up-to-date.
    const patientDeliveries = getPatientDeliveries(patientId);

    if (patientDeliveries.length === 0) {
      return {
        totalDeliveries: 0,
        lastDeliveryDate: null
      };
    }

    const lastDelivery = patientDeliveries.
    filter((d) => d.delivery_date).
    sort((a, b) => new Date(b.delivery_date) - new Date(a.delivery_date))[0];

    // Get most common day - FIX: Add time component to avoid timezone shift
    const dayCounts = patientDeliveries.reduce((acc, d) => {
      try {
        // CRITICAL FIX: Add T12:00:00 to force noon local time, avoiding timezone shifts
        const day = format(new Date(d.delivery_date + 'T12:00:00'), 'EEEE');
        acc[day] = (acc[day] || 0) + 1;
      } catch (e) {/* ignore invalid dates */}
      return acc;
    }, {});

    const mostCommonDay = Object.keys(dayCounts).length > 0 ?
    Object.keys(dayCounts).reduce((a, b) => dayCounts[a] > dayCounts[b] ? a : b) :
    null;

    return {
      totalDeliveries: patientDeliveries.length,
      lastDeliveryDate: lastDelivery ? lastDelivery.delivery_date : null,
      mostCommonDay: mostCommonDay,
      dayFrequency: dayCounts
    };
  }, [getPatientDeliveries]);

  const getStoreOverview = useCallback((cityIdOverride = null) => {
    const currentCityFilter = cityIdOverride !== null ? cityIdOverride : selectedCityId;

    // CRITICAL: Admins see ALL stores regardless of city filter
    let cityStores;
    if (currentUser && userHasRole(currentUser, 'admin')) {
      cityStores = [...stores]; // All stores for admins
    } else {
      cityStores = stores.filter((store) =>
      currentCityFilter === "all" || store.city_id === currentCityFilter
      );
    }

    // COMPANY SCOPE (owner report Dec 19 2026): an admin's Store Overview listed
    // every store in the app, so a picked company still showed the other
    // company's stores and patients. The company's own stores are the ceiling.
    if (companyStoreSet) {
      cityStores = cityStores.filter((store) => store?.id && companyStoreSet.has(String(store.id)));
    }

    // Filter stores by dispatcher's assigned stores (non-admins only)
    if (currentUser && (userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin')) {
      const dispatcherStoreIds = currentUser.store_ids || [];
      cityStores = cityStores.filter((store) => dispatcherStoreIds.includes(store.id));
    }

    return cityStores.map((store) => {
      const storePatients = allPatients.filter((p) => p.store_id === store.id);

      return {
        ...store,
        patientCount: storePatients.length
      };
    }).sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity));
  }, [stores, selectedCityId, allPatients, currentUser, companyStoreSet]);

  // ── STORE PATIENT REFRESH (owner spec Nov 24 2026) ────────────────────
  // Store Overview: every patient for the selected city + company, with a
  // per-store bar drawn under each card's phone number. Patient Database:
  // just the selected store. Both take over the header spinner.
  const [patientRefresh, setPatientRefresh] = useState({ active: false, byStore: {}, doneByStore: {} });

  // OWNER BUG (Nov 20 2026): tapping a store card sometimes opened a DIFFERENT
  // store's patient database. Cause: the store shown is decided by two writers
  // (the `store` URL param and the `storeFilter` state) and a URL-sync run that
  // still holds the previous search can write the old store back over the one
  // just tapped. `storeSelectionRef` stamps the explicit choice, and the sync
  // effect below refuses to adopt a stale param while that stamp is fresh.
  const storeSelectionRef = useRef({ id: null, at: 0 });
  const markStoreSelection = useCallback((storeId) => {
    storeSelectionRef.current = { id: storeId, at: Date.now() };
  }, []);

  const handleStoreOverviewClick = useCallback((storeId) => {
    console.log(`[Patients] handleStoreOverviewClick called with storeId: ${storeId}`);
    markStoreSelection(storeId);
    setStoreFilter(storeId);

    // Auto-select the store's city
    const selectedStore = stores.find((s) => s.id === storeId);
    if (selectedStore?.city_id) {
      setSelectedCityId(selectedStore.city_id);
    }

    // Build from the REAL address bar, not the router's location: other code
    // (Layout's replaceState path) can change the query without the router
    // knowing, and a stale base re-injects an older store.
    const urlParams = new URLSearchParams(window.location.search);
    urlParams.set('store', storeId);
    const newUrl = `${location.pathname}?${urlParams.toString()}`;
    console.log(`[Patients] Navigating to: ${newUrl}`);
    navigate(newUrl, { replace: true });
  }, [navigate, location.pathname, stores, markStoreSelection]);

  const getStoreName = useCallback((storeId) => {
    const store = stores.find((s) => s.id === storeId);
    return store ? store.name : "Unknown Store";
  }, [stores]);

  const getStorePatientCount = useCallback((storeId) => {
    return allPatients.filter((p) => p.store_id === storeId).length;
  }, [allPatients]);

  const getDistanceFromStore = useCallback((patient) => {
    if (patient.distance_from_store) {
      return patient.distance_from_store;
    }
    if (!patient.store_id || !patient.latitude || !patient.longitude) {
      return null;
    }
    const store = stores.find((s) => s.id === patient.store_id);
    if (!store?.latitude || !store?.longitude) {
      return null;
    }
    return calculateDistance(store.latitude, store.longitude, patient.latitude, patient.longitude);
  }, [stores]);

  const getAssignedDriversForStore = useCallback((store) => {
    if (!store) return {
      weekdayAM: 'N/A', weekdayPM: 'N/A',
      saturdayAM: 'N/A', saturdayPM: 'N/A',
      sundayAM: 'N/A', sundayPM: 'N/A'
    };

    // Helper to find driver by ID and return their display name
    const getDriverName = (driverId, fallbackName, isEnabled) => {
      // If disabled, return 'Off'
      if (isEnabled === false) return 'Off';

      if (driverId && allUsers && allUsers.length > 0) {
        // CRITICAL FIX: Match against both id (for merged users) and user_id (for AppUser records)
        const driver = allUsers.find((d) => d && (d.id === driverId || d.user_id === driverId));
        if (driver) {
          return getDriverDisplayName(driver);
        }
      }

      // Fallback to legacy name field if ID not found
      if (fallbackName) {
        const driver = allUsers.find((d) => d && d.full_name === fallbackName);
        if (driver) {
          return getDriverDisplayName(driver);
        }
        return fallbackName;
      }

      return 'N/A';
    };

    return {
      weekdayAM: getDriverName(store.weekday_am_driver_id, store.driver_weekday_am, store.weekday_am_enabled),
      weekdayPM: getDriverName(store.weekday_pm_driver_id, store.driver_weekday_pm, store.weekday_pm_enabled),
      saturdayAM: getDriverName(store.saturday_am_driver_id, store.driver_saturday_am, store.saturday_am_enabled),
      saturdayPM: getDriverName(store.saturday_pm_driver_id, store.driver_saturday_pm, store.saturday_pm_enabled),
      sundayAM: getDriverName(store.sunday_am_driver_id, store.sunday_am_am, store.sunday_am_enabled),
      sundayPM: getDriverName(store.sunday_pm_driver_id, store.sunday_pm_pm, store.sunday_pm_enabled)
    };
  }, [allUsers]);

  // Initial user authentication and access check.
  // This useEffect will run once to establish currentUser and hasAccess.
  useEffect(() => {
    const initUserAndAccess = async () => {
      // Keep isLoading true initially until access is determined AND context data is loaded.
      const fetchedUser = await getEffectiveUser();
      setCurrentUser(fetchedUser); // Setting currentUser will trigger the next useEffect.

      if (!fetchedUser) {
        console.warn("No user found, access denied");
        setHasAccess(false);
        // If no user, isLoading will eventually be set to false by the combined effect.
        return;
      }

      console.log(`🔑 [Patients] === USER ROLE CHECK ===`);
      console.log(`   User: ${getDriverDisplayName(fetchedUser)}`);
      console.log(`   Platform role: ${fetchedUser.role}`);
      console.log(`   App roles (array): ${JSON.stringify(fetchedUser.app_roles)}`);
      console.log(`   Primary app role: ${getPrimaryRole(fetchedUser)}`);
      console.log(`   ✅ IS APP OWNER (dual admin check via function): ${isAppOwner(fetchedUser)}`);

      if (userHasRole(fetchedUser, 'admin') || userHasRole(fetchedUser, 'dispatcher')) {
        console.log("✅ [Patients] Admin/Dispatcher access granted");
        setHasAccess(true);
        // Cities will be loaded from AppDataContext - no need to fetch here
      } else {
        const isDriverOnly = userHasRole(fetchedUser, 'driver') &&
        !userHasRole(fetchedUser, 'admin') &&
        !userHasRole(fetchedUser, 'dispatcher');
        if (isDriverOnly) {
          console.log("❌ [Patients] Driver-only user, access denied");
          setHasAccess(false);
        } else {
          console.log("❌ [Patients] User role not explicitly granted access, denying by default.");
          setHasAccess(false);
        }
        setCities([]); // No cities for unauthorized users or drivers
      }
    };

    initUserAndAccess();

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        // Close all possible overlays/forms and clear search
        setSearchTerm("");
        setShowPatientForm(false);
        setSelectedPatient(null);
        setEditingPatient(null);

        setShowDeliveryForm(false);
        setPatientForNewDelivery(null);
        setShowDeleteConfirm(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []); // Runs only once on mount

  // Combined useEffect for final isLoading state
  useEffect(() => {
    // isLoading remains true until all conditions are met or access is definitively denied.
    if (currentUser === undefined) {// Still waiting for initUserAndAccess to run
      setIsLoading(true);
    } else if (!hasAccess) {// Access denied after initUserAndAccess
      setIsLoading(false);
    } else if (hasAccess && contextDataLoaded && cities.length > 0) {// All good, data and access ready
      setIsLoading(false);
    }
    // If hasAccess is true but contextDataLoaded is false, or cities are not yet loaded, isLoading remains true.
  }, [currentUser, hasAccess, contextDataLoaded, cities]);

  // Auto-select a patient when ?patient=<id> is in the URL
  useEffect(() => {
    if (!allPatients.length) return;
    const urlParams = new URLSearchParams(location.search);
    const patientIdFromQuery = urlParams.get('patient');
    if (!patientIdFromQuery) return;
    const found = allPatients.find((p) => p?.id === patientIdFromQuery);
    if (found) {
      setSelectedPatient(found);
      // Remove param from URL so it doesn't persist on back/forward
      urlParams.delete('patient');
      navigate(`${location.pathname}?${urlParams.toString()}`, { replace: true });
    }
  }, [allPatients, location.search]);

  // Effect to read store filter from URL query parameters and update state
  // ALSO: Auto-redirect dispatchers to their first assigned store (bypass Store Overview)
  useEffect(() => {
    const urlParams = new URLSearchParams(location.search);
    const storeIdFromQuery = urlParams.get('store');

    // A stale run must never undo a store the user just picked. While the stamp
    // is fresh, rewrite the URL to the chosen store instead of adopting it.
    const stamped = storeSelectionRef.current;
    if (stamped.id && Date.now() - stamped.at < 3000 && storeIdFromQuery !== stamped.id) {
      const p = new URLSearchParams(window.location.search);
      p.set('store', stamped.id);
      navigate(`${location.pathname}?${p.toString()}`, { replace: true });
      return;
    }

    if (storeIdFromQuery && storeFilter !== storeIdFromQuery) {
      setStoreFilter(storeIdFromQuery);
      // Keep the city filter in step with the store filter so the two can never
      // disagree and show a mix of stores.
      if (storeIdFromQuery !== 'all') {
        const s = stores.find((st) => st.id === storeIdFromQuery);
        if (s?.city_id && s.city_id !== selectedCityId) setSelectedCityId(s.city_id);
      }
    } else if (!storeIdFromQuery && storeFilter !== "all") {
      setStoreFilter("all");
    }

    // Auto-select store for dispatchers when no store is in URL
    if (!storeIdFromQuery && currentUser && (userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin')) {
      const dispatcherStoreIds = currentUser.store_ids || [];
      if (dispatcherStoreIds.length > 0) {
        // Pick the first assigned store and navigate directly to it
        const firstStoreId = dispatcherStoreIds[0];
        const newParams = new URLSearchParams(location.search);
        newParams.set('store', firstStoreId);
        navigate(`${location.pathname}?${newParams.toString()}`, { replace: true });
      }
    }
  }, [location.search, currentUser, stores, selectedCityId, navigate, location.pathname]);

  // New useEffect to handle auto-selection of city once data is loaded
  useEffect(() => {
    // Only run if cities are loaded, current user is available, and no city has been manually selected yet.
    if (cities.length > 0 && currentUser && selectedCityId === "all") {
      // 1. If user has a city_id set in their profile, use that first
      if (currentUser.city_id) {
        setSelectedCityId(currentUser.city_id);
        return;
      }

      // 2. Fallback to first city if no city_id is set for the user or if geolocation is not used
      if (cities.length > 0) {
        setSelectedCityId(cities[0].id);
      }
    }
  }, [cities, currentUser, selectedCityId]);

  // Add ResizeObserver to track header width and dynamically calculate layout
  useEffect(() => {
    console.log(`[Patients - ResizeObserver useEffect] Starting... isMobile: ${isMobile}, headerElement exists: ${!!headerElement}`);

    if (!headerElement) {
      console.log(`[Patients - ResizeObserver useEffect] headerElement is null, exiting`);
      return;
    }

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.contentRect.width;
        setHeaderWidth(width);

        // Simple two-rule breakpoint logic:
        // Rule 1: isMobile = true, OR
        // Rule 2: Screen width < 840px
        const shouldBeCompact = isMobile || width < 840;
        console.log(`[Patients - ResizeObserver] isMobile: ${isMobile}, width: ${width}, shouldBeCompact: ${shouldBeCompact}`);
        setUseCompactLayout(shouldBeCompact);
      }
    });

    resizeObserver.observe(headerElement);
    console.log(`[Patients - ResizeObserver] Observer attached successfully`);

    return () => {
      resizeObserver.disconnect();
    };
  }, [headerElement, isMobile]);

  // Memoized filtered patients - MOVED EARLIER TO FIX INITIALIZATION ERROR

  const filteredPatients = useMemo(() => {
    let availablePatients = allPatients || [];

    // COMPANY SCOPE (owner directive Dec 15 2026): patients belong to a store, and
    // a store to a company, so a company-assigned user only sees their own
    // company's patients. A patient with no store is kept rather than hidden.
    if (companyStoreIds && companyStoreIds.size > 0) {
      availablePatients = availablePatients.filter(
        (patient) => !patient?.store_id || companyStoreIds.has(String(patient.store_id))
      );
    }

    // SIMPLIFIED: Dispatcher filtering by store_id only
    if (currentUser && (userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin')) {
      const dispatcherStoreIds = currentUser.store_ids || [];
      if (dispatcherStoreIds.length > 0) {
        availablePatients = availablePatients.filter((p) => {
          return p && p.store_id && dispatcherStoreIds.includes(p.store_id);
        });
      } else {
        // If dispatcher has no assigned stores, show nothing
        availablePatients = [];
      }
    }

    // Apply search filter
    if (searchTerm.trim()) {
      availablePatients = availablePatients.filter((patient) => patientMatchesSearch(patient, searchTerm));
    }

    // Apply city filter - applies to ALL users (admins included)
    if (selectedCityId !== "all") {
      const storesInSelectedCity = new Set(stores.filter((s) => s.city_id === selectedCityId).map((s) => s.id));
      availablePatients = availablePatients.filter((p) => p && storesInSelectedCity.has(p.store_id));
    }

    // Apply store filter
    if (storeFilter && storeFilter !== 'all') {
      availablePatients = availablePatients.filter((p) => p && p.store_id === storeFilter);
    }

    // Apply status filter
    if (statusFilter && statusFilter !== 'all') {
      availablePatients = availablePatients.filter((p) => p && p.status === statusFilter);
    }

    return availablePatients.map((patient) => ({
      ...patient,
      // Enrich patient object with last_delivery_date if not already present
      last_delivery_date: getDeliveryStats(patient.id).lastDeliveryDate
    }));
  }, [allPatients, searchTerm, storeFilter, statusFilter, selectedCityId, stores, getDeliveryStats, currentUser, companyStoreIds]);

  // The global filter stores selectedDate as 'yyyy-MM-dd'. new Date('2026-11-10')
  // parses as UTC midnight, which lands on the previous day west of UTC (Nov 13
  // 2026 owner report: picking a date loaded the wrong day). Parse the stored
  // form as LOCAL midnight.
  const selectedDateObj = useMemo(() => {
    if (!selectedDate) return null;
    if (selectedDate instanceof Date) return isNaN(selectedDate.getTime()) ? null : selectedDate;
    const m = String(selectedDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const d = new Date(selectedDate);
    return isNaN(d.getTime()) ? null : d;
  }, [selectedDate]);

  // ── Selected-date delivery slice ──────────────────────────────────────────
  // Cards must show the statuses of the PICKED date, not of whatever slice the
  // dashboard happened to leave in memory. Merge three sources, freshest last:
  // the full server-cached delivery list, the context (selected-date) slice,
  // and an IDB read for the picked date (which survives a cold/offline boot).
  const selectedDateStr = useMemo(() => {
    if (!selectedDate) return format(new Date(), 'yyyy-MM-dd');
    if (selectedDate instanceof Date) return format(selectedDate, 'yyyy-MM-dd');
    const m = String(selectedDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? String(selectedDate) : format(new Date(selectedDate), 'yyyy-MM-dd');
  }, [selectedDate]);

  useEffect(() => {
    let alive = true;
    setIdbDateDeliveries([]);
    (async () => {
      try {
        const { offlineDB } = await import('@/components/utils/offlineDatabase');
        const rows = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr);
        if (alive) setIdbDateDeliveries(Array.isArray(rows) ? rows : []);
      } catch {
        if (alive) setIdbDateDeliveries([]);
      }
    })();
    return () => { alive = false; };
  }, [selectedDateStr]);

  const selectedDateDeliveries = useMemo(() => {
    const byId = new Map();
    (allDriverDeliveries || []).forEach((d) => {
      if (d?.id && d?.delivery_date === selectedDateStr) byId.set(d.id, d);
    });
    (idbDateDeliveries || []).forEach((d) => {
      if (d?.id && d?.delivery_date === selectedDateStr) byId.set(d.id, d);
    });
    (deliveries || []).forEach((d) => {
      if (d?.id && d?.delivery_date === selectedDateStr) byId.set(d.id, { ...(byId.get(d.id) || {}), ...d });
    });
    return Array.from(byId.values());
  }, [allDriverDeliveries, idbDateDeliveries, deliveries, selectedDateStr]);

  // ── Month dots (same semantics as the Dashboard calendar) ──────────────────
  useEffect(() => {
    if (!isCalendarOpen || !calendarMonth) return;
    let alive = true;
    (async () => {
      try {
        const { offlineDB } = await import('@/components/utils/offlineDatabase');
        const y = calendarMonth.getFullYear();
        const m = calendarMonth.getMonth();
        const pad = (n) => String(n).padStart(2, '0');
        const fromStr = `${y}-${pad(m + 1)}-01`;
        const toStr = `${y}-${pad(m + 1)}-${new Date(y, m + 1, 0).getDate()}`;
        // Dots follow the SAME patients the page is showing: the store filter
        // when one is set, otherwise every store of the selected city.
        let storeIds = null;
        if (storeFilter && storeFilter !== 'all') storeIds = [storeFilter];
        else if (selectedCityId && selectedCityId !== 'all') {
          storeIds = (stores || []).filter((st) => st?.city_id === selectedCityId).map((st) => st.id).filter(Boolean);
        }
        const flags = await offlineDB.getDeliveryCalendarFlags(fromStr, toStr, null, storeIds);
        if (alive) setPatientCalendarBaseFlags(flags || {});
      } catch {
        if (alive) setPatientCalendarBaseFlags({});
      }
    })();
    return () => { alive = false; };
  }, [isCalendarOpen, calendarMonth, storeFilter, selectedCityId, stores]);

  // In-memory overlay (selected date is the freshest) — pure memo, no IDB read,
  // so realtime delivery updates never re-trigger a month scan.
  const patientCalendarFlags = useMemo(() => {
    const merged = { ...(patientCalendarBaseFlags || {}) };
    let storeIds = null;
    if (storeFilter && storeFilter !== 'all') storeIds = [storeFilter];
    else if (selectedCityId && selectedCityId !== 'all') {
      storeIds = (stores || []).filter((st) => st?.city_id === selectedCityId).map((st) => st.id).filter(Boolean);
    }
    (selectedDateDeliveries || []).forEach((d) => {
      if (!d?.delivery_date) return;
      if (storeIds && storeIds.length > 0 && !storeIds.includes(d.store_id)) return;
      const f = merged[d.delivery_date] || (merged[d.delivery_date] = { hasAny: false, hasCompleted: false, hasFailed: false });
      f.hasAny = true;
      if (d.status === 'completed') f.hasCompleted = true;
      if (d.status === 'failed') f.hasFailed = true;
    });
    return merged;
  }, [patientCalendarBaseFlags, selectedDateDeliveries, storeFilter, selectedCityId, stores]);

  // Augment filteredPatients with selected-date delivery info and display priority
  const patientsWithDeliveryInfoAndPriority = useMemo(() => {
    const todayActiveDeliveries = selectedDateDeliveries.filter((d) => ['pending', 'in_transit', 'completed', 'failed'].includes(d.status));

    const getPatientScoreForDisplayPriority = (patient, recurringInfo, daysSince) => {
      // High scores here indicate lower display priority
      // This is a simplified version just for display badges, not the full sorting logic
      if (daysSince >= 99999) return 450; // No last delivery date, very low priority

      if (!recurringInfo) {
        if (daysSince >= 28) return 50;
        if (daysSince >= 14) return 60;
        if (daysSince >= 7) return 70;
        return 80;
      }

      switch (recurringInfo.type) {
        case 'daily':
          return daysSince <= 14 ? 0 : 400;
        case 'weekly':
          const dayMapForGetDay = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
          const todayDayStr = dayMapForGetDay[getDay(new Date())];
          if (recurringInfo.days.includes(todayDayStr)) {
            return daysSince <= 14 ? 10 : 400;
          }
          return 300;
        case 'multi-weekly':
          if (getLastDeliveryDate(patient)) {
            const lastDeliveryDate = new Date(getLastDeliveryDate(patient));
            const nextDue = addWeeks(lastDeliveryDate, recurringInfo.weeks);
            const daysUntilDue = differenceInCalendarDays(nextDue, new Date());
            if (daysUntilDue <= 3 && daysUntilDue >= -3) {
              return daysSince <= recurringInfo.weeks * 7 + 7 ? 20 : 400;
            }
          }
          return 350;
        case 'bi-monthly':
          if (getLastDeliveryDate(patient)) {
            const lastDeliveryDate = new Date(getLastDeliveryDate(patient));
            const nextDue = addMonths(lastDeliveryDate, 2);
            const daysUntilDue = differenceInCalendarDays(nextDue, new Date());
            if (daysUntilDue <= 7 && daysUntilDue >= -7) {
              return daysSince <= 90 ? 25 : 400;
            }
          }
          return 370;
        case 'monthly':
          if (getLastDeliveryDate(patient)) {
            const lastDeliveryDate = new Date(getLastDeliveryDate(patient));
            const nextDue = addMonths(lastDeliveryDate, 1);
            const daysUntilDue = differenceInCalendarDays(nextDue, new Date());
            if (daysUntilDue <= 3 && daysUntilDue >= -3) {
              return daysSince <= 60 ? 30 : 400;
            }
          }
          return 380;
        default:
          return 500;
      }
    };

    return filteredPatients.map((patient) => {
      const patientTodayDelivery = todayActiveDeliveries.filter((d) => d.patient_id === patient.id).sort((a, b) => (a.status === 'in_transit' ? 0 : a.status === 'pending' ? 1 : 2) - (b.status === 'in_transit' || b.status === 'picked_up' ? 0 : b.status === 'pending' ? 1 : 2) || (a.stop_order || Infinity) - (b.stop_order || Infinity))[0];
      const daysSince = getDaysSinceLastDelivery(getLastDeliveryDate(patient), new Date());
      const recurring = getRecurringInfo(patient);

      let displayPriority = 'normal';

      if (patientTodayDelivery && ['pending', 'in_transit'].includes(patientTodayDelivery.status)) {
        displayPriority = 'on_route';
      } else if (patient.status === 'inactive') {
        displayPriority = 'inactive';
      } else {
        // Derive priority from the sorting score logic, but simplified for display
        const score = getPatientScoreForDisplayPriority(patient, recurring, daysSince);
        if (score <= 30) {
          displayPriority = 'urgent';
        } else if (daysSince >= 28) {
          displayPriority = 'overdue';
        } else if (daysSince >= 14) {
          displayPriority = 'due_soon';
        } else if (score >= 300) {
          displayPriority = 'low';
        }
      }

      // Negative keywords (deceased, old, moved, wrong, do not deliver) are the absolute lowest display priority
      const negativeKeywords = ['deceased', 'old', 'moved', 'wrong', 'do not deliver'];
      const patientDataString = [patient.full_name, patient.address, patient.notes].filter(Boolean).join(' ').toLowerCase();
      if (negativeKeywords.some((kw) => patientDataString.includes(kw))) {
        displayPriority = 'excluded';
      }

      // Calculate distance for sorting and display
      const distanceFromStore = getDistanceFromStore(patient);

      return {
        ...patient,
        todayDelivery: patientTodayDelivery,
        displayPriority: displayPriority,
        distance_from_store: distanceFromStore // Add the calculated distance here
      };
    });
  }, [filteredPatients, selectedDateDeliveries, getDistanceFromStore, selectedDate]);

  const handleSaveDelivery = useCallback(async (deliveryData) => {
    const { createDeliveryLocal } = await import('../components/utils/offlineMutations');
    const trackingNumber = `DLV${Date.now()}`;
    try {
      await createDeliveryLocal({ ...deliveryData, tracking_number: trackingNumber });
      invalidate('Delivery'); // Invalidate Delivery cache
      invalidate('Patient'); // Invalidate Patient cache as last_delivery_date might change
      setShowDeliveryForm(false);
      setPatientForNewDelivery(null);
    } catch (error) {
      console.error("Error creating delivery:", error);
      alert("Failed to schedule delivery.");
      throw error;
    }
  }, []);

  const handleAddToRoute = useCallback((patient) => {
    const store = stores.find((s) => s.id === patient.store_id);
    if (!store) {
      setPatientForNewDelivery({ ...patient, forceOpenDriverOnLoad: true });
      setShowDeliveryForm(true);
      return;
    }

    // Use the suggested date from the patient card if provided
    const suggestedDate = patient.suggestedDate || (() => {
      const now = new Date();
      const currentHour = now.getHours();
      const currentMinute = now.getMinutes();
      const currentTotalMinutes = currentHour * 60 + currentMinute;
      const currentDay = now.getDay();
      const isWeekend = currentDay === 0 || currentDay === 6;

      let latestPickupTime = null;
      if (isWeekend) {
        if (store.weekend_pm_enabled && store.weekend_pm_end) {
          latestPickupTime = store.weekend_pm_end;
        } else if (store.weekend_am_enabled && store.weekend_am_end) {
          latestPickupTime = store.weekend_am_end;
        }
      } else {
        if (store.weekday_pm_enabled && store.weekday_pm_end) {
          latestPickupTime = store.weekday_pm_end;
        } else if (store.weekday_am_enabled && store.weekday_am_end) {
          latestPickupTime = store.weekday_am_end;
        }
      }

      let isAfterPickup = false;
      if (latestPickupTime) {
        const [pickupHour, pickupMinute] = latestPickupTime.split(':').map(Number);
        const pickupTotalMinutes = pickupHour * 60 + pickupMinute;
        isAfterPickup = currentTotalMinutes > pickupTotalMinutes;
      }

      const isAfter6PM = currentHour >= 18;

      if (isAfterPickup || isAfter6PM) {
        const nextDay = new Date(now);
        nextDay.setDate(now.getDate() + 1);
        return format(nextDay, 'yyyy-MM-dd');
      } else {
        return format(now, 'yyyy-MM-dd');
      }
    })();

    const selectedDateObj = new Date(`${suggestedDate}T00:00:00`);
    const dayOfWeek = selectedDateObj.getDay();
    const amDriverId = dayOfWeek === 6 ?
    store.saturday_am_driver_id :
    dayOfWeek === 0 ?
    store.sunday_am_driver_id :
    store.weekday_am_driver_id;
    const pmDriverId = dayOfWeek === 6 ?
    store.saturday_pm_driver_id :
    dayOfWeek === 0 ?
    store.sunday_pm_driver_id :
    store.weekday_pm_driver_id;

    // Pre-select the scheduled driver; if none exists, force the dropdown open
    const resolvedDriverId = amDriverId || pmDriverId || null;

    setPatientForNewDelivery({
      ...patient,
      suggestedDate: suggestedDate,
      initialDriverId: resolvedDriverId,
      forceOpenDriverOnLoad: !resolvedDriverId
    });

    setShowDeliveryForm(true);
  }, [stores]);

  const handleSavePatient = useCallback(async (patientData, shouldReturnPatient = false) => {
    try {
      const { createPatientLocal, updatePatientLocal } = await import('../components/utils/offlineMutations');
      // CRITICAL: duplicateMode ('newAddress' / 'duplicate') creates a NEW patient
      // record — editingPatient is only set to prefill the form with the original's
      // data, so it must NOT be updated. Without this guard the original patient's
      // address was being overwritten with the new address AND a second record was
      // created — only the new record should exist.
      const isEditing = !!editingPatient && !patientFormMode;
      let savedPatient;

      // IMPORTANT: DO NOT process address/unit extraction for manual patient edits.
      // The PatientForm already provides `address` and `unit_number` fields
      // based on direct user input. Automatic extraction logic (`parseAddressAndUnit`)
      // is primarily intended for CSV imports where raw address strings might contain units.

      if (isEditing) {
        await updatePatientLocal(editingPatient.id, patientData);
        // Create the updated patient object for immediate UI update
        savedPatient = {
          ...editingPatient,
          ...patientData,
          updated_date: new Date().toISOString() // Ensure updated_date is current
        };
      } else {
        savedPatient = await createPatientLocal(patientData);
      }

      // Update local state immediately without full reload - this refreshes only affected cards
      setAllPatients((prev) => {
        if (isEditing) {
          // Update existing patient in the list
          return prev.map((p) => p.id === savedPatient.id ? savedPatient : p);
        } else {
          // Add new patient to the list
          return [...prev, savedPatient];
        }
      });

      // Only invalidate Patient cache (not all caches) for future fetches by AppDataContext
      invalidate('Patient');

      // If we need to return the patient (called from DeliveryForm), invoke the callback
      if (shouldReturnPatient && patientFormCallback) {
        patientFormCallback(savedPatient);
        setPatientFormCallback(null);
      }

      // Close form immediately - no need to wait for data reload
      setShowPatientForm(false);
      setEditingPatient(null);
      setPatientFormMode(null);

      // If we just edited the selected patient, update the selection too
      if (isEditing && selectedPatient?.id === savedPatient.id) {
        setSelectedPatient(savedPatient);
      }
    } catch (error) {
      console.error("Error saving patient:", error);
      alert("Failed to save patient. Please try again.");
    }
  }, [editingPatient, selectedPatient, patientFormCallback, patientFormMode]);

  const handleEditPatient = useCallback((patient) => {
    // OWNER DIRECTIVE (Dec 15 2026): "only the Dispatchers and App Owner should
    // have access to edit patient records." The pencil is already hidden for
    // everyone else; this refuses the opener itself so a stale handler cannot
    // slip the form open.
    if (!canEditPatientRecords(currentUser)) return;
    // On mobile, don't auto-open the details sheet when the user taps Edit on a
    // card — opening the form is enough. Selecting the patient here would slide
    // the MobilePatientDetailsSheet up behind the form, so it reappears every
    // time the user saves ("Update Patient") with no way to close it. Desktop
    // keeps the right-panel selection behaviour.
    if (!isMobile) setSelectedPatient(patient);
    setEditingPatient(patient);
    setShowPatientForm(true);
  }, [isMobile, currentUser]);

  const handleDeletePatient = useCallback(async (patient) => {
    // Allow admins to delete patients
    if (!userHasRole(currentUser, 'admin')) {
      alert('You do not have permission to delete patients.');
      return;
    }

    try {
      const { deletePatientLocal } = await import('../components/utils/offlineMutations');
      await deletePatientLocal(patient.id);
      await invalidate('Patient');
      // Remove the patient from the local state immediately
      pruneDeletedPatients([patient.id]);
      // If the deleted patient was selected, clear selection
      if (selectedPatient?.id === patient.id) {
        setSelectedPatient(null);
      }
    } catch (error) {
      console.error('Error deleting patient:', error);
      alert('Failed to delete patient.');
    }
  }, [currentUser, selectedPatient]);

  const handleImportPatients = useCallback(async (importResults) => {
    setImportInProgress(true);
    try {
      // The import has already been completed in the PatientImport component
      // We just need to refresh the data and show a success message
      console.log('Import completed with results:', importResults);

      // Calculate store-specific statistics from the import results
      const storeImportStats = {};
      let totalNew = 0;
      let totalUpdated = 0;

      if (importResults.fileResults && Array.isArray(importResults.fileResults)) {
        importResults.fileResults.forEach((result) => {
          if (result.status === 'new' || result.status === 'updated') {
            const storeId = result.store_id;
            if (!storeImportStats[storeId]) {
              storeImportStats[storeId] = { new: 0, updated: 0 };
            }
            if (result.status === 'new') {
              storeImportStats[storeId].new++;
              totalNew++;
            } else if (result.status === 'updated') {
              storeImportStats[storeId].updated++;
              totalUpdated++;
            }
          }
        });
      }

      // Store import stats in state for display on store cards
      setImportStats({
        totalNew: totalNew,
        totalUpdated: totalUpdated,
        byStore: storeImportStats,
        timestamp: new Date()
      });

      // Invalidate all relevant caches. AppDataContext will handle refetching data.
      invalidate('Patient');
      invalidate('Store');
      invalidate('City'); // Assuming cities might be impacted by store updates, though usually static
      invalidate('Delivery'); // In case last_delivery_date changes for updated patients
      invalidate('User'); // Users are unlikely to change through patient import, but for completeness
      invalidate('AppUser'); // AppUsers are unlikely to change through patient import, but for completeness

      // Show success message based on results
      const successfulCount = totalNew + totalUpdated;
      if (successfulCount > 0) {
        alert(`Successfully imported ${successfulCount} patients! ${totalNew} new, ${totalUpdated} updated.${importResults.failed > 0 ? ` ${importResults.failed} failed.` : ''}`);
      } else if (importResults.failed > 0) {
        alert(`Import failed: ${importResults.failed} patients could not be imported.`);
      }

      // Close the import modal
      setShowPatientImport(false);
    } finally {
      setImportInProgress(false);
    }
  }, []);

  const handleDeleteAllPatients = useCallback(async () => {
    if (!isAppOwner(currentUser)) {
      alert('You do not have permission to delete all patients. This action is restricted to the App Owner.');
      return;
    }

    if (filteredPatients.length === 0) {
      alert('No patients found matching the current view to delete.');
      return;
    }

    const confirmed = confirm(`Are you sure you want to delete ${filteredPatients.length} patients displayed? This action cannot be undone.`);
    if (!confirmed) return;

    try {
      let deletedCount = 0;
      let errorCount = 0;

      const { deletePatientLocal } = await import('../components/utils/offlineMutations');
      for (const patient of filteredPatients) {
        try {
          await deletePatientLocal(patient.id);
          deletedCount++;

          if (deletedCount < filteredPatients.length) {
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
        } catch (error) {
          console.error(`Error deleting patient ${patient.id}:`, error);
          errorCount++;

          if (error.message && error.message.includes('429')) {
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }
        }
      }

      await invalidate('Patient');
      // Filter out deleted patients from the local state
      setAllPatients((prev) => prev.filter((p) => !filteredPatients.some((dp) => dp.id === p.id)));
      setSelectedPatient(null);

      if (errorCount === 0) {
        alert(`Successfully deleted ${deletedCount} patients.`);
      } else {
        alert(`Deleted ${deletedCount} patients successfully. ${errorCount} deletions failed.`);
      }
    } catch (error) {
      console.error('Error during deletion process:', error);
      alert('Error during deletion process. Please check which patients were deleted and try again if needed.');
    }
  }, [currentUser, filteredPatients]);

  const handlePatientStatusChange = useCallback(async (patient, isActive) => {
    const userRole = currentUser?.app_role;
    if (!['admin', 'dispatcher'].includes(userRole)) {
      alert('You do not have permission to change patient status.');
      return;
    }
    try {
      const { updatePatientLocal } = await import('../components/utils/offlineMutations');
      const newStatus = isActive ? 'active' : 'inactive';
      await updatePatientLocal(patient.id, { status: newStatus });
      invalidate('Patient'); // Invalidate only Patient cache for AppDataContext
      // Update the local state immediately
      setAllPatients((prev) => prev.map((p) => p.id === patient.id ? { ...p, status: newStatus } : p));
      // If the selected patient's status changed, update the selected patient too
      if (selectedPatient?.id === patient.id) {
        setSelectedPatient((prev) => prev ? { ...prev, status: newStatus } : null);
      }
    } catch (error) {
      console.error('Error updating patient status:', error);
      alert('Failed to update patient status.');
    }
  }, [currentUser, selectedPatient]);

  // Memoize the sorted patients
  const sortedAndFilteredPatients = React.useMemo(() => {
    // Apply the advanced sorting logic to the augmented patients
    return sortPatients(patientsWithDeliveryInfoAndPriority);
  }, [patientsWithDeliveryInfoAndPriority]);

  // Determine if we are in an "overview" context
  // Show Store Overview only when first landing on page (no store param in URL) and no search
  const urlParams = new URLSearchParams(location.search);
  const storeParamInUrl = urlParams.get('store');
  const inOverviewContext = !storeParamInUrl && !searchTerm;

  const userRole = currentUser?.app_role;
  const canManagePatients = ['admin', 'dispatcher'].includes(userRole);
  const canCreatePatients = ['admin', 'dispatcher'].includes(userRole);
  const isAdmin = ['admin'].includes(userRole);

  const runPatientRefresh = useCallback(async (storeIds) => {
    const ids = [...new Set((storeIds || []).filter(Boolean))];
    if (ids.length === 0) return;
    const expectedCounts = {};
    ids.forEach((id) => {
      const store = (stores || []).find((st) => st && st.id === id);
      expectedCounts[id] = store?.patientCount || 0;
    });
    setPatientRefresh({ active: true, byStore: Object.fromEntries(ids.map((id) => [id, 0])), doneByStore: {} });
    try {
      // OWNER SPEC (Nov 24 2026): driver names come from IndexedDB first and land in
      // the UI before the patient pull starts, so cards and filters never show a
      // stale AppUser name while the sync is running.
      const idbUsers = await refreshDriverNamesFromIdb();
      if (idbUsers.length > 0) {
        setAllUsers((prev) => mergeDriverNames(prev, idbUsers));
      }
      const result = await refreshPatientsForStores({
        storeIds: ids,
        expectedCounts,
        onProgress: ({ storeId, loaded, done }) => {
          // OWNER REPORT (Nov 24 2026): bars froze just before the end because a store
          // can come back with fewer rows than its cached count. `done` snaps the bar
          // to full the moment that store's pull finishes.
          setPatientRefresh((prev) => (prev.active
            ? {
              ...prev,
              byStore: { ...prev.byStore, [storeId]: loaded },
              doneByStore: done ? { ...prev.doneByStore, [storeId]: true } : prev.doneByStore,
            }
            : prev));
        },
      });
      publishRefreshedPatients(result.patients);
      // Fold the fresh rows straight into page state so the counts move even if
      // the patientsUpdated listener is paused for any reason.
      if (result.patients.length > 0) {
        setAllPatients((prev) => {
          const byId = new Map((prev || []).filter(Boolean).map((p) => [p.id, p]));
          result.patients.forEach((p) => { if (p?.id) byId.set(p.id, p); });
          return Array.from(byId.values());
        });
      }
    } catch (error) {
      console.warn('[Patients] store patient refresh failed:', error?.message || error);
    } finally {
      // Let the bars sit at 100% for a beat, then clear them.
      setTimeout(() => setPatientRefresh({ active: false, byStore: {}, doneByStore: {} }), 1200);
    }
  }, [stores]);

  const handleOverviewPatientRefresh = useCallback(async () => {
    const overviewStores = getStoreOverview(isAdmin ? 'all' : selectedCityId) || [];
    await runPatientRefresh(overviewStores.map((st) => st.id));
  }, [getStoreOverview, isAdmin, selectedCityId, runPatientRefresh]);

  const handleDatabasePatientRefresh = useCallback(async () => {
    const ids = storeFilter && storeFilter !== 'all'
      ? [storeFilter]
      : (getStoreOverview(isAdmin ? 'all' : selectedCityId) || []).map((st) => st.id);
    await runPatientRefresh(ids);
  }, [storeFilter, getStoreOverview, isAdmin, selectedCityId, runPatientRefresh]);

  // FULL PATIENT PULL (owner report Dec 15 2026): "he is not seeing the entire data
  // for the stores that are part of the RGistics company. Seems he is only seeing
  // the most recent days patient count for the deliveries on that date." The counts
  // on the store cards come from the patients the device happens to have cached, so
  // a device that has only synced recent dates shows recent patients only. Once per
  // session (per company) this pulls every patient for the stores in view, the same
  // work as tapping refresh, so the counts are the store's whole database.
  const autoPatientPullRef = useRef(false);
  useEffect(() => {
    if (autoPatientPullRef.current) return;
    if (!stores || stores.length === 0) return;
    if (patientRefresh.active) return;
    const scopeIds = getEffectiveCompanyIds();
    const scopeKey = `rxdeliver_patient_pull|${new Date().toISOString().slice(0, 10)}|${scopeIds && scopeIds.size ? [...scopeIds].sort().join('-') : 'all'}`;
    try {
      if (sessionStorage.getItem(scopeKey)) return;
      sessionStorage.setItem(scopeKey, '1');
    } catch (_) { /* private mode: the ref below still stops a loop */ }
    autoPatientPullRef.current = true;
    const ids = (getStoreOverview(isAdmin ? 'all' : selectedCityId) || []).map((st) => st.id).filter(Boolean);
    if (ids.length > 0) runPatientRefresh(ids);
  }, [stores.length, isAdmin, selectedCityId, getStoreOverview, runPatientRefresh, patientRefresh.active]);



  // Show import button only for app owners / admins
  const showImportButton = isAppOwner(currentUser) || userHasRole(currentUser, 'admin');

  // Function to render either the dispatcher message or the admin store overview
  const renderStoreOverviewCards = useCallback(() => {
    // This function will be the main conditional render for the overview vs list.
    // It should return JSX for the overview, or null if the patient list should be rendered.

    // If not in an "overview" context, then this function doesn't render anything,
    // allowing the patient list to be rendered.
    if (!inOverviewContext) {
      return null;
    }

    // Now we are in an "overview" context (storeFilter="all" and no searchTerm)
    // Check role to determine what type of overview to show
    // We explicitly check app_role from currentUser for consistency with other parts of the component.
    // The `userRoles` array was temporary for the initial access check in useEffect.
    if (currentUser?.app_role === 'dispatcher') {
      return (
        <div className="flex-1 flex flex-col overflow-hidden">
          <div className="p-6 pb-4 flex-shrink-0">
            <h2 className="text-xl font-semibold" style={{ color: 'var(--text-slate-800)' }}>
              Select Store to View Patients
            </h2>
          </div>
          <div className="flex-1 overflow-y-auto px-6 pb-6">
            <Card className="mt-4 bg-surface border-surface">
              <CardContent className="p-6 text-center text-soft">
                Please select a store to view patients from the dropdown above.
              </CardContent>
            </Card>
          </div>
        </div>);

    }

    // If not dispatcher (and in overview context), it must be an admin (due to how 'inOverviewContext' is used in the main render flow)
    // For admin in overview context, show ALL stores, regardless of the currently selectedCityId in the filter dropdown
    const effectiveCityIdForAdminOverview = isAdmin ? "all" : selectedCityId;
    const storeData = getStoreOverview(effectiveCityIdForAdminOverview);

    if (storeData.length === 0) {
      return (
        <div className="flex-1 flex flex-col overflow-hidden">
          <div className="p-6 pb-4 flex-shrink-0">
            <h2 className="text-xl font-semibold" style={{ color: 'var(--text-slate-800)' }}>
              Select Store to View Patients
            </h2>
          </div>
          <div className="flex-1 overflow-y-auto px-6 pb-6">
            <Card className="mt-4 bg-surface border-surface">
              <CardContent className="p-6 text-center text-soft">No stores found for this city.</CardContent>
            </Card>
          </div>
        </div>);

    }

    return (
      <StoreOverview
        stores={storeData}
        allPatients={allPatients}
        deliveries={deliveries}
        onStoreSelect={handleStoreOverviewClick}
        importStats={importStats}
        getAssignedDrivers={getAssignedDriversForStore}
        refreshProgressByStore={patientRefresh.active ? patientRefresh.byStore : null}
        refreshDoneByStore={patientRefresh.active ? patientRefresh.doneByStore : null} />);

  }, [inOverviewContext, currentUser, isAdmin, selectedCityId, getStoreOverview, allPatients, deliveries, handleStoreOverviewClick, importStats, getAssignedDriversForStore, patientRefresh]);

  // NOW WE CAN HAVE EARLY RETURNS AFTER ALL HOOKS ARE CALLED

  if (isLoading) {
    return (
      <div className="h-full flex flex-col min-h-0">
        <div className="flex-shrink-0 p-6 bg-surface" style={{ borderBottom: '1px solid var(--border-slate-200)' }}>
          <h1 className="text-3xl font-bold text-body">Patient Database</h1>
        </div>
        <div className="flex-1 flex items-center justify-center">
          <p className="text-label">Loading patient data...</p>
        </div>
      </div>);

  }

  if (!hasAccess) {
    return (
      <div className="h-full flex flex-col min-h-0">
        <div className="flex-shrink-0 p-6 bg-surface" style={{ borderBottom: '1px solid var(--border-slate-200)' }}>
          <h1 className="text-3xl font-bold text-body">Patient Database</h1>
        </div>
        <div className="flex-1 flex items-center justify-center">
          <p className="text-red-600">You do not have permission to view this page.</p>
        </div>
      </div>);

  }

  return (
    <div className="h-full flex flex-col min-h-0" style={{ background: 'var(--bg-slate-50)' }}>
      {/* Static Header - Only show when NOT in overview context */}
      {!inOverviewContext &&
      <div className="flex-shrink-0 shadow-sm bg-surface" style={{ borderBottom: '1px solid var(--border-slate-200)' }}>
          <div className="px-3 py-2" ref={headerRef}>
            {useCompactLayout ? (
          /* Mobile Layout */
          <>
                <div className="flex flex-col gap-3 mb-4">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <SmartRefreshIndicator inline={true} onManualRefresh={handleDatabasePatientRefresh} />
                      <h1 className="text-2xl font-bold text-body">Patient Database</h1>
                      <Badge
                    className="text-white px-2.5 py-0.5 text-sm font-semibold rounded-md"
                    style={{
                      backgroundColor: storeFilter !== 'all' ?
                      stores.find((s) => s.id === storeFilter)?.color || '#10B981' :
                      '#10B981'
                    }}>
                        {sortedAndFilteredPatients.length}
                      </Badge>
                    </div>
                    {canCreatePatients &&
                <Button
                  onClick={() => {setShowPatientForm(true);setEditingPatient(null);}}
                  size="sm"
                  className="bg-emerald-600 hover:bg-emerald-700 gap-1 h-9">
                        <Plus className="w-4 h-4" />
                        Add
                      </Button>
                }
                  </div>
                </div>
              </>) : (

          /* Desktop Layout */
          <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 mb-4">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-3xl font-bold text-body">Patient Database</h1>
                    <Badge className="bg-primary text-white px-3 py-1 text-lg font-semibold rounded-[10px] inline-flex items-center border transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 border-transparent shadow hover:bg-primary/80"

                style={{
                  backgroundColor: storeFilter !== 'all' ?
                  stores.find((s) => s.id === storeFilter)?.color || '#10B981' :
                  '#10B981'
                }}>
                      {sortedAndFilteredPatients.length}
                    </Badge>
                    <SmartRefreshIndicator inline={true} onManualRefresh={handleDatabasePatientRefresh} />
                  </div>
                  <p className="mt-1 text-label">Manage patient information and delivery preferences</p>
                </div>
                <div className="flex gap-3 flex-wrap items-center">

                  {canCreatePatients &&
              <Button
                onClick={() => {setShowPatientForm(true);setEditingPatient(null);}}
                className="bg-emerald-600 hover:bg-emerald-700 gap-2">
                      <Plus className="w-4 h-4" />
                      Add Patient
                    </Button>
              }
                </div>
              </div>)
          }

            {/* Search & Filter - Dynamic Responsive Layout based on container width */}
            <div className={`flex flex-col gap-4`}>
              {useCompactLayout ?
            // Mobile/Compact Layout: 2 rows
            <>
                  {/* Row 1: Search and Import Button */}
                  <div className="flex gap-2 items-center">
                    <div className="relative flex-1">
                      <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 w-4 h-4" style={{ color: 'var(--text-slate-400)' }} />
                      <Input
                    placeholder="Search patients..."
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="pl-10 w-full" />
                      {searchTerm &&
                  <Button variant="ghost" size="icon" className="absolute right-2 top-1/2 transform -translate-y-1/2 h-7 w-7" onClick={() => setSearchTerm("")}>
                          <X className="w-4 h-4" style={{ color: 'var(--text-slate-400)' }} />
                        </Button>
                  }
                    </div>
                    
                  </div>

                  {/* Row 2: All filters */}
                  <div className="flex gap-2 flex-wrap">
                    {/* COMPANY FILTER (owner report Dec 19 2026): the pick that used
                        to live only in the sidebar menu, right here on the page. */}
                    <div className="space-y-1 flex-1">
                      <span className="text-xs font-medium text-body-2">Company</span>
                      <CompanyFilterSelect currentUser={currentUser} triggerClassName="w-full h-9 !min-h-0 text-body bg-surface" className="!border-[var(--menu-border)]" />
                    </div>
                    {/* City Filter - MOVED FIRST */}
                    <div className="space-y-1 flex-1">
                      <span className="text-xs font-medium text-body-2">City</span>
                      <Select
                    value={selectedCityId}
                    onValueChange={(cityId) => {
                      setSelectedCityId(cityId);

                      // When selecting "All Cities", also select "All Stores"
                      if (cityId === 'all') {
                        setStoreFilter('all');
                        const urlParams = new URLSearchParams(location.search);
                        urlParams.set('store', 'all');
                        navigate(`${location.pathname}?${urlParams.toString()}`, { replace: true });
                      }
                      // For specific city, reset store to 'all' but keep on Patient Database screen
                      else if (storeFilter !== 'all') {
                        setStoreFilter('all');
                        const urlParams = new URLSearchParams(location.search);
                        urlParams.set('store', 'all');
                        navigate(`${location.pathname}?${urlParams.toString()}`, { replace: true });
                      }
                    }}
                    disabled={!userHasRole(currentUser, 'admin') && currentUser.city_id}>
                        <SelectTrigger className="w-full h-9 text-body bg-surface" style={{ borderColor: 'var(--menu-border)' }}>
                          <SelectValue placeholder="City..." />
                        </SelectTrigger>
                        <SelectContent className="max-h-[300px] overflow-y-auto text-body bg-surface border-surface">
                          {userHasRole(currentUser, 'admin') ?
                      <>
                              <SelectItem value="all">All Cities</SelectItem>
                              {cities.map((city) =>
                        <SelectItem key={city.id} value={city.id}>{city.name}</SelectItem>
                        )}
                            </> :

                      cities.
                      filter((city) => currentUser.city_id ? city.id === currentUser.city_id : true).
                      map((city) =>
                      <SelectItem key={city.id} value={city.id}>{city.name}</SelectItem>
                      )
                      }
                        </SelectContent>
                      </Select>
                    </div>

                    {/* Store Filter - Hide if dispatcher with only one store */}
                    {!((userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin') && currentUser.store_ids?.length === 1) &&
                <div className="space-y-1 flex-1">
                        <span className="text-xs font-medium text-body-2">Store</span>
                        <Select
                    value={storeFilter}
                    onValueChange={(value) => {
                      console.log(`[Patients] Store filter changed to: ${value}`);
                      setStoreFilter(value);

                      // Auto-select corresponding city when store is selected
                      if (value !== 'all') {
                        const selectedStore = stores.find((s) => s.id === value);
                        if (selectedStore?.city_id && selectedStore.city_id !== selectedCityId) {
                          setSelectedCityId(selectedStore.city_id);
                        }
                      }

                      const urlParams = new URLSearchParams(location.search);
                      urlParams.set('store', value);
                      navigate(`${location.pathname}?${urlParams.toString()}`, { replace: true });
                    }}>
                          <SelectTrigger className="w-full h-9 text-body bg-surface" style={{ borderColor: 'var(--menu-border)' }}>
                            <SelectValue placeholder="Store..." />
                          </SelectTrigger>
                          <SelectContent className="max-h-[300px] overflow-y-auto text-body bg-surface border-surface">
                            <SelectItem value="all">
                              {selectedCityId === "all" ? "All Patients" : `All in ${cities.find((c) => c.id === selectedCityId)?.name || "city"}`}
                            </SelectItem>
                            {stores.
                      filter((store) => {
                        // COMPANY SCOPE (owner report Dec 19 2026): only the picked
                        // company's stores are ever offered.
                        if (companyStoreSet && !companyStoreSet.has(String(store.id))) return false;
                        // Admins see ALL stores when city is "all"
                        if (userHasRole(currentUser, 'admin') && selectedCityId === "all") return true;
                        // Filter by selected city
                        if (selectedCityId !== "all" && store.city_id !== selectedCityId) return false;
                        // Filter by dispatcher's assigned stores
                        if ((userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin')) {
                          return currentUser.store_ids?.includes(store.id);
                        }
                        return true;
                      }).
                      map((store) =>
                      <SelectItem key={store.id} value={store.id}>
                                  {store.name}
                                </SelectItem>
                      )}
                          </SelectContent>
                        </Select>
                      </div>
                }

                    {/* Status Filter */}
                    <div className="space-y-1 flex-1">
                      <span className="text-xs font-medium text-body-2">Status</span>
                      <Select value={statusFilter} onValueChange={setStatusFilter}>
                        <SelectTrigger className="w-full h-9 text-body bg-surface" style={{ borderColor: 'var(--menu-border)' }}>
                          <SelectValue placeholder="Status..." />
                        </SelectTrigger>
                        <SelectContent className="max-h-[300px] overflow-y-auto text-body bg-surface border-surface">
                          <SelectItem value="all">All Statuses</SelectItem>
                          <SelectItem value="active">Active</SelectItem>
                          <SelectItem value="inactive">Inactive</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                </> :

            // Desktop Layout: Single row with spacer
            <div className="flex gap-4 items-end">
                  {/* COMPANY FILTER (owner report Dec 19 2026) */}
                  <div className="space-y-1 w-40 flex-shrink-0">
                    <span className="text-sm font-medium text-body-2">Company</span>
                    <CompanyFilterSelect currentUser={currentUser} triggerClassName="w-full text-body bg-surface" className="!border-[var(--menu-border)]" />
                  </div>
                  {/* Search */}
                  <div className="relative w-80 flex-shrink-0">
                    <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 w-4 h-4" style={{ color: 'var(--text-slate-400)' }} />
                    <Input
                  placeholder="Search patients..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="pl-10 w-full" />
                    {searchTerm &&
                <Button variant="ghost" size="icon" className="absolute right-2 top-1/2 transform -translate-y-1/2 h-7 w-7" onClick={() => setSearchTerm("")}>
                        <X className="w-4 h-4" style={{ color: 'var(--text-slate-400)' }} />
                      </Button>
                }
                  </div>

                  {/* Calendar Picker */}
                  <Popover open={isCalendarOpen} onOpenChange={(open) => { setIsCalendarOpen(open); if (open) setCalendarMonth(selectedDateObj || new Date()); }}>
                    <PopoverTrigger asChild>
                      <Button variant="outline" size="sm" className="h-10 px-3 gap-2 text-sm font-medium flex-shrink-0 text-body bg-surface border-surface">
                        <CalendarIcon className="w-4 h-4" />
                        {selectedDateObj ? format(selectedDateObj, 'EEE MMM dd') : 'Pick date'}
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent className="w-auto p-0 z-[1000] text-body bg-surface border-surface" align="start">
                      <Calendar
                        mode="single"
                        selected={selectedDateObj || undefined}
                        onSelect={(date) => {
                          if (!date) return;
                          setIsCalendarOpen(false);
                          setSelectedDate(date);
                        }}
                        month={calendarMonth}
                        onMonthChange={setCalendarMonth}
                        components={{
                          DayContent: ({ date }) => {
                            const dateStr = format(date, 'yyyy-MM-dd');
                            const info = patientCalendarFlags[dateStr];
                            if (!info?.hasAny) return <span>{date.getDate()}</span>;
                            const hasFinishedStops = info.hasCompleted || info.hasFailed;
                            // Same rules as the Dashboard calendar: blue while
                            // nothing is finished yet, green for completed,
                            // red for failed (dots can combine).
                            const showBlue = !hasFinishedStops;
                            const showGreen = hasFinishedStops && info.hasCompleted;
                            const showRed = hasFinishedStops && info.hasFailed;
                            return (
                              <div className="flex flex-col items-center justify-center gap-0.5">
                                <span>{date.getDate()}</span>
                                <span className="flex gap-px">
                                  {showBlue && <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: '#3b82f6' }} />}
                                  {showGreen && <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: '#16a34a' }} />}
                                  {showRed && <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: '#ef4444' }} />}
                                </span>
                              </div>);
                          }
                        }}
                        footer={
                          <div className="px-3 pb-2 pt-1 border-t border-surface">
                            <TooltipProvider><Tooltip>
                              <TooltipTrigger asChild>
                                <button type="button" onClick={() => { const today = new Date(); setCalendarMonth(today); setSelectedDate(today); setIsCalendarOpen(false); }}
                                  className="w-full flex items-center justify-center gap-1 p-1.5 rounded text-xs text-label"
                                  onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--bg-slate-100)'; e.currentTarget.style.color = 'var(--text-slate-800)'; }}
                                  onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = 'var(--text-slate-600)'; }}>
                                  <Clock className="w-3 h-3" />Today
                                </button>
                              </TooltipTrigger>
                              <TooltipContent><p>Go to today</p></TooltipContent>
                            </Tooltip></TooltipProvider>
                          </div>
                        }
                        className="rdp p-3 text-body" />
                    </PopoverContent>
                  </Popover>

                  {/* Spacer */}
                  <div className="flex-1"></div>

                  {/* Dropdowns */}
                  <div className="flex gap-2">
                    {/* City Filter - MOVED FIRST */}
                    <div className="space-y-1 w-40 flex-shrink-0">
                      <span className="text-sm font-medium text-body-2">City</span>
                      <Select
                    value={selectedCityId}
                    onValueChange={(cityId) => {
                      setSelectedCityId(cityId);

                      // When "All Cities" is selected, also select "All Stores"
                      if (cityId === 'all') {
                        setStoreFilter('all');
                        const urlParams = new URLSearchParams(location.search);
                        urlParams.set('store', 'all');
                        navigate(`${location.pathname}?${urlParams.toString()}`, { replace: true });
                      }
                      // For specific city, reset store to 'all' to stay on Patient Database
                      else if (storeFilter !== 'all') {
                        setStoreFilter('all');
                        const urlParams = new URLSearchParams(location.search);
                        urlParams.set('store', 'all');
                        navigate(`${location.pathname}?${urlParams.toString()}`, { replace: true });
                      }
                    }}
                    disabled={!userHasRole(currentUser, 'admin') && currentUser.city_id}>
                        <SelectTrigger className="w-full text-body bg-surface" style={{ borderColor: 'var(--menu-border)' }}>
                          <SelectValue placeholder="Filter by city..." />
                        </SelectTrigger>
                        <SelectContent className="max-h-[300px] overflow-y-auto text-body bg-surface border-surface">
                          {userHasRole(currentUser, 'admin') ?
                      <>
                              <SelectItem value="all">All Cities</SelectItem>
                              {cities.map((city) =>
                        <SelectItem key={city.id} value={city.id}>{city.name}</SelectItem>
                        )}
                            </> :

                      cities.
                      filter((city) => currentUser.city_id ? city.id === currentUser.city_id : true).
                      map((city) =>
                      <SelectItem key={city.id} value={city.id}>{city.name}</SelectItem>
                      )
                      }
                        </SelectContent>
                      </Select>
                    </div>

                    {/* Store Filter - Hide if dispatcher with only one store */}
                    {!((userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin') && currentUser.store_ids?.length === 1) &&
                <div className="space-y-1 w-40 flex-shrink-0">
                        <span className="text-sm font-medium text-body-2">Store</span>
                        <Select
                    value={storeFilter}
                    onValueChange={(value) => {
                      console.log(`[Patients] Store filter changed to: ${value}`);
                      setStoreFilter(value);

                      // Auto-select corresponding city when store is selected
                      if (value !== 'all') {
                        const selectedStore = stores.find((s) => s.id === value);
                        if (selectedStore?.city_id && selectedStore.city_id !== selectedCityId) {
                          setSelectedCityId(selectedStore.city_id);
                        }
                      }

                      const urlParams = new URLSearchParams(location.search);
                      urlParams.set('store', value);
                      navigate(`${location.pathname}?${urlParams.toString()}`, { replace: true });
                    }}>
                          <SelectTrigger className="w-full text-body bg-surface" style={{ borderColor: 'var(--menu-border)' }}>
                            <SelectValue placeholder="Filter by store..." />
                          </SelectTrigger>
                          <SelectContent className="max-h-[300px] overflow-y-auto text-body bg-surface border-surface">
                            <SelectItem value="all">
                              {selectedCityId === "all" ? "All Patients" : `All in ${cities.find((c) => c.id === selectedCityId)?.name || "selected city"}`}
                            </SelectItem>
                            {stores.
                      filter((store) => {
                        // COMPANY SCOPE (owner report Dec 19 2026): only the picked
                        // company's stores are ever offered.
                        if (companyStoreSet && !companyStoreSet.has(String(store.id))) return false;
                        // Admins see ALL stores when city is "all"
                        if (userHasRole(currentUser, 'admin') && selectedCityId === "all") return true;
                        // Filter by selected city
                        if (selectedCityId !== "all" && store.city_id !== selectedCityId) return false;
                        // Filter by dispatcher's assigned stores
                        if ((userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin')) {
                          return currentUser.store_ids?.includes(store.id);
                        }
                        return true;
                      }).
                      map((store) =>
                      <SelectItem key={store.id} value={store.id}>
                                  {store.name}
                                </SelectItem>
                      )}
                          </SelectContent>
                        </Select>
                      </div>
                }

                    {/* Status Filter */}
                    <div className="space-y-1 w-40 flex-shrink-0">
                      <span className="text-sm font-medium text-body-2">Status</span>
                      <Select value={statusFilter} onValueChange={setStatusFilter}>
                        <SelectTrigger className="w-full text-body bg-surface" style={{ borderColor: 'var(--menu-border)' }}>
                          <SelectValue placeholder="Status..." />
                        </SelectTrigger>
                        <SelectContent className="max-h-[300px] overflow-y-auto text-body bg-surface border-surface">
                          <SelectItem value="all">All Statuses</SelectItem>
                          <SelectItem value="active">Active</SelectItem>
                          <SelectItem value="inactive">Inactive</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                </div>
            }
            </div>
          </div>
        </div>
      }

      {/* Patient Database Header - Only show IN overview context */}
      {inOverviewContext &&
      <div className="flex-shrink-0 shadow-sm bg-surface" style={{ borderBottom: '1px solid var(--border-slate-200)' }}>
          <div className="p-4">
            <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
              <div className="flex-1">
                <div className="flex items-center gap-3">
                  <h1 className="text-3xl font-bold text-body">Store Overview</h1>
                  <SmartRefreshIndicator inline={true} onManualRefresh={handleOverviewPatientRefresh} />
                </div>
                <p className="mt-1 text-label">Select a store to view and manage patients</p>
              </div>
              {/* COMPANY FILTER (owner report Dec 19 2026): the Store Overview
                  header had no filters at all, so an admin with two companies had
                  no way to narrow the store cards to the picked one. */}
              <CompanyFilterSelect currentUser={currentUser} triggerClassName="w-[10rem] text-body bg-surface" className="!border-[var(--menu-border)]" />
            </div>
          </div>
        </div>
      }

      {/* Scrollable Content */}
      <div className="flex flex-1 overflow-hidden">
        {renderStoreOverviewCards() ||
        <>
            {/* Left Panel - Patient List */}
            <div className="flex-1 flex flex-col">
              {/* Patients Grid - Responsive */}
              <div className="flex-1 overflow-y-auto py-3 px-3">
                <AnimatePresence>
                  {sortedAndFilteredPatients.length === 0 ?
                <Card className="col-span-full bg-surface border-surface">
                      <CardContent className="p-6 text-center text-soft">
                        {allPatients.length === 0 ?
                    "No patients found in your assigned stores." :

                    <div className="space-y-2">
                            <p>No patients match your search criteria or filters.</p>
                            {isAdmin && storeFilter !== "all" &&
                      <Button
                        variant="outline"
                        onClick={() => {
                          setStoreFilter("all");
                          setSearchTerm("");
                          const urlParams = new URLSearchParams(location.search);
                          urlParams.delete('store');
                          navigate(`${location.pathname}?${urlParams.toString()}`, { replace: true });
                        }}
                        className="mt-2">
                                Back to Store Overview
                              </Button>
                      }
                          </div>
                    }
                      </CardContent>
                    </Card> :

                <div
                  className="grid gap-2"
                  style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(256px, 1fr))' }}>
                      {sortedAndFilteredPatients.map((patient) =>
                  <PatientCard
                    key={patient.id}
                    patient={patient}
                    store={stores.find((s) => s.id === patient.store_id)}
                    drivers={drivers}
                    allPatients={allPatients}
                    allDeliveries={selectedDateDeliveries}
                    onEdit={(p) => handleEditPatient(p)}
                    onDelete={(p) => handleDeletePatient(p)}
                    onCreateDelivery={(p) => handleAddToRoute(p)}
                    onSelect={(p) => setSelectedPatient(p)}
                    isSelected={selectedPatient?.id === patient.id}
                    showStoreBadge={storeFilter === "all" || storeFilter === "all" && selectedCityId !== "all"}
                    displayPriority={patient.displayPriority}
                    todayDelivery={patient.todayDelivery}
                    onStatusToggle={handlePatientStatusChange}
                    currentUser={currentUser} />

                  )}
                    </div>
                }
                </AnimatePresence>
              </div>
            </div>

            {/* Resizable Divider for Right Panel */}
            <ResizableDivider
            storageKey="rxdeliver_patients_panel_width"
            defaultWidth={440}
            minWidth={320}
            maxWidth={600}
            onWidthChange={setRightPanelWidth}
            side="right" />

            {/* Right Panel - Delivery Analytics and Recent Deliveries */}
            <div
            className="flex flex-col overflow-hidden hidden lg:flex"
            style={{ width: `${rightPanelWidth}px`, flexShrink: 0, background: 'var(--bg-slate-100)', borderLeft: '1px solid var(--border-slate-200)' }}>
              <PatientDetails
              patient={selectedPatient}
              deliveries={selectedPatient ? getPatientDeliveries(selectedPatient.id) : []}
              deliveryStats={selectedPatient ? getDeliveryStats(selectedPatient.id) : null}
              currentUser={currentUser}
              onEditDelivery={(delivery) => {
                setEditingDeliveryId(delivery.id);
                setPatientForNewDelivery(selectedPatient);
                setShowDeliveryForm(true);
              }}
              allPatients={allPatients}
              stores={stores}
              drivers={drivers}
              allDeliveries={deliveries} />

            </div>
          </>
        }
      </div>

      {/* Modals */}
      <AnimatePresence>
        {showPatientForm &&
        <>
          {console.log('🔍 [Patients] Rendering PatientForm with props:', {
            citiesCount: cities?.length,
            currentUserCityId: currentUser?.city_id,
            storesCount: stores?.length
          })}
          <PatientForm
            patient={editingPatient}
            onSave={handleSavePatient}
            onCancel={() => {
              setShowPatientForm(false);
              setEditingPatient(null);
              setPatientFormCallback(null);
              setPatientFormMode(null);
            }}
            stores={stores}
            cities={cities}
            allPatients={allPatients}
            currentUser={currentUser}
            duplicateMode={patientFormMode}
            onCreateDuplicate={(p) => {setPatientFormMode('newAddress');setEditingPatient(p);}}
            returnPatientOnSave={!!patientFormCallback} />
        </>
        }
      </AnimatePresence>

      <AnimatePresence>
        {showDeliveryForm &&
        <DeliveryForm
          delivery={editingDeliveryId ? allDriverDeliveries.find((d) => d.id === editingDeliveryId) || deliveries.find((d) => d.id === editingDeliveryId) || null : null}
          initialPatientId={!editingDeliveryId ? patientForNewDelivery?.id : undefined}
          suggestedDate={!editingDeliveryId ? patientForNewDelivery?.suggestedDate : undefined}
          initialDriverId={!editingDeliveryId ? patientForNewDelivery?.initialDriverId : undefined}
          forceOpenDriverOnLoad={!editingDeliveryId && patientForNewDelivery?.forceOpenDriverOnLoad === true}
          patients={allPatients}
          stores={stores}
          drivers={drivers}
          currentUser={currentUser}
          allDeliveries={deliveries}
          onSave={(deliveryData) => {
            setEditingDeliveryId(null);
            if (!editingDeliveryId) handleSaveDelivery(deliveryData);else
            {setShowDeliveryForm(false);setPatientForNewDelivery(null);}
          }}
          onCancel={() => {
            setEditingDeliveryId(null);
            setShowDeliveryForm(false);
            setPatientForNewDelivery(null);
          }}
          closeOnSave={true}
          onCreatePatient={(callback) => {
            setPatientFormCallback(() => callback);
            setShowPatientForm(true);
          }}
          openMode={editingDeliveryId ? null : "add_to_route"} />

        }
      </AnimatePresence>

      {/* Floating Import Progress Indicator */}

      {/* Mobile-only: the SAME slide-out patient panel the dashboard's stop card
          menu opens (owner request Nov 26 2026). The local slide-up sheet kept
          losing its top edge behind the mobile header; PatientHistoryPanel is the
          proven one (fixed right drawer, z-52000, above header and bottom nav) and
          fetches its own deliveries, so the page only passes the patient. */}
      {isMobile &&
      <PatientHistoryPanel
        patient={selectedPatient}
        currentUser={currentUser}
        onClose={() => setSelectedPatient(null)}
        onEditDelivery={(delivery) => {
          setEditingDeliveryId(delivery.id);
          setPatientForNewDelivery(selectedPatient);
          setShowDeliveryForm(true);
          setSelectedPatient(null);
        }} />

      }

    </div>);

}