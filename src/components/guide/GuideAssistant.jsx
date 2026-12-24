/**
 * GuideAssistant.jsx — Floating conversational guide assistant for RxDeliver.
 * Provides step-by-step guidance, quick actions, contextual tips, and onboarding.
 * Works offline — no API calls required for core functionality.
 *
 * Positioning: On mobile, the floating button sits above the FAB controls which
 * sit above the stop cards. It reads --stop-cards-height (set by Dashboard) and
 * --bottom-nav-height to compute its position dynamically.
 */
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { Sparkles, X, Send, ChevronRight, RotateCcw, Lightbulb, Navigation, ChevronDown, ChevronUp, ImagePlus, Loader2 } from 'lucide-react';
import { useAppData } from '@/components/utils/AppDataContext';
import { isAppOwner, userHasRole, getPrimaryRole } from '@/components/utils/userRoles';
import { QUICK_ACTIONS, FLOWS, PAGE_TIPS, PAGE_CONTEXT, matchIntent } from './guideFlows';
import {
  detectPatientQuery,
  findPatientByName,
  findAllPatientsByName,
  findCurrentDeliveryPatient,
  getPatientDeliveryStats,
  buildPatientResponse,
} from './patientQueryHandler';
import { getLocalDeliveryPredictions } from '@/components/deliveries/getLocalDeliveryPredictions';
import { askRxAssist, notifyOwnerOfEscalation, isRxAssistLikelyUnavailable, resolveRxAssistAction, looksLikeDataQuestion } from '@/components/utils/rxAssistClient';
import { base44 } from '@/api/base44Client';
import { updateDeliveryLocal } from '@/components/utils/offlineMutations';

const STORAGE_KEY = 'rxdeliver_guide_seen';
const CONVERSATION_KEY = 'rxdeliver_guide_conversation';
const DAILY_GREETING_KEY = 'rxdeliver_guide_daily_greeting_v4';
import { isFirstRunSetupComplete, FIRST_RUN_EVENT } from '@/components/utils/firstRunGate';
import { edmontonTodayKey } from '@/components/utils/albertaTime';


const MOTIVATIONAL_QUOTES = [
  "The way to get started is to quit talking and begin doing. — Walt Disney",
  "Success is not final, failure is not fatal: it is the courage to continue that counts. — Winston Churchill",
  "Believe you can and you're halfway there. — Theodore Roosevelt",
  "It always seems impossible until it's done. — Nelson Mandela",
  "The only way to do great work is to love what you do. — Steve Jobs",
  "Don't watch the clock; do what it does. Keep going. — Sam Levenson",
  "The future depends on what you do today. — Mahatma Gandhi",
  "Every accomplishment starts with the decision to try. — Unknown",
  "You don't have to be great to start, but you have to start to be great. — Zig Ziglar",
  "The hard days are what make you stronger. — Aly Raisman",
  "Mile by mile, it's a style; but yard by yard, it's hard. — Unknown",
  "Done is better than perfect.",
  "Small steps every day add up to big results.",
  "Your patients are counting on you. Let's make it happen! 🚀",
  "Smooth roads never make good drivers. Keep pushing! 💪",
];

// FAB is h-10 (40px) + 10px gap above stop cards + 8px gap above FAB
const FAB_HEIGHT = 40;
const FAB_GAP = 10;
const GUIDE_GAP = 8;

export default function GuideAssistant() {
  const location = useLocation();
  const navigate = useNavigate();
  const { currentUser, deliveries: appDeliveries, patients: appPatients, stores: appStores, drivers: appDrivers } = useAppData();
  const [isOpen, setIsOpen] = useState(false);
  const [isStopCardExpanded, setIsStopCardExpanded] = useState(false);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  // When the delivery form is open on mobile, the global FAB relocates into
  // the form header — hide the floating button in that case.
  const [isDeliveryFormOpen, setIsDeliveryFormOpen] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 850 : false
  );
  // Ref to the latest handleOpen so the window-exposed opener always calls the
  // current version (handleOpen is declared further down via useCallback).
  const handleOpenRef = useRef(null);
  const [isBulkEditPanelOpen, setIsBulkEditPanelOpen] = useState(false);
  const [hasSeenIntro, setHasSeenIntro] = useState(() => {
    try { return localStorage.getItem(STORAGE_KEY) === 'true'; } catch { return false; }
  });
  const [messages, setMessages] = useState([]);
  const [inputValue, setInputValue] = useState('');
  const [activeFlow, setActiveFlow] = useState(null);
  const [currentStepId, setCurrentStepId] = useState(null);
  const [showQuickActions, setShowQuickActions] = useState(true);
  const [isQuickActionsCollapsed, setIsQuickActionsCollapsed] = useState(false);
  const [showTips, setShowTips] = useState(false);
  // RxAssist (AI engine) state — free-text unmatched questions route here.
  const [isAiThinking, setIsAiThinking] = useState(false);
  const [pageTipIndex, setPageTipIndex] = useState(0);
  const scrollRef = useRef(null);
  const inputRef = useRef(null);

  // ── Track Dashboard selected driver/date so Patient Info reflects the
  //    currently-selected route instead of always assuming "today".
  const [dashboardCtx, setDashboardCtx] = useState(() => {
    if (typeof window === 'undefined') return null;
    return window.__currentDashboardContext || null;
  });
  useEffect(() => {
    const handler = (e) => setDashboardCtx(e?.detail || window.__currentDashboardContext || null);
    window.addEventListener('dashboardContextChanged', handler);
    return () => window.removeEventListener('dashboardContextChanged', handler);
  }, []);

  // ── Track stop card expansion and dialog open state ──────────────────────────
  // Hide the FAB when a stop card is expanded but no dialog/form is open.
  useEffect(() => {
    const handleExpand = (e) => setIsStopCardExpanded(!!(e?.detail?.cardId));
    const handleDialogOpen = () => setIsDialogOpen(true);
    const handleDialogClose = () => setIsDialogOpen(false);

    window.addEventListener('stopCardExpandedChange', handleExpand);
    // Re-use the existing pauseBackgroundSync / resumeBackgroundSync events which
    // are fired when forms/dialogs open and close (DeliveryForm, PatientForm, etc.)
    const handleBulkEditPanel = (e) => setIsBulkEditPanelOpen(!!e?.detail?.open);
    window.addEventListener('pauseBackgroundSync', handleDialogOpen);
    window.addEventListener('resumeBackgroundSync', handleDialogClose);
    const handleDeliveryFormOpen = (e) => setIsDeliveryFormOpen(!!e?.detail?.open);
    window.addEventListener('bulkEditPanelStateChange', handleBulkEditPanel);
    window.addEventListener('deliveryFormOpenChange', handleDeliveryFormOpen);
    return () => {
      window.removeEventListener('stopCardExpandedChange', handleExpand);
      window.removeEventListener('pauseBackgroundSync', handleDialogOpen);
      window.removeEventListener('resumeBackgroundSync', handleDialogClose);
      window.removeEventListener('bulkEditPanelStateChange', handleBulkEditPanel);
      window.removeEventListener('deliveryFormOpenChange', handleDeliveryFormOpen);
    };
  }, []);

  // Track mobile viewport width so the relocation only applies on mobile.
  useEffect(() => {
    const onResize = () => setIsMobileViewport(window.innerWidth < 850);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Expose an open handle so the delivery form header button can open the guide,
  // and listen for the same intent via a custom event as a fallback.
  useEffect(() => {
    const openHandler = () => handleOpenRef.current && handleOpenRef.current();
    window.__openGuideAssistant = openHandler;
    window.addEventListener('openGuideAssistant', openHandler);
    return () => {
      delete window.__openGuideAssistant;
      window.removeEventListener('openGuideAssistant', openHandler);
    };
  }, []);

  // Hide when camera overlay (label scanner or barcode scanner) is open
  const [isCameraOverlayOpen, setIsCameraOverlayOpen] = React.useState(false);
  useEffect(() => {
    const handler = (e) => setIsCameraOverlayOpen(!!e?.detail?.open);
    window.addEventListener('cameraOverlayChange', handler);
    return () => window.removeEventListener('cameraOverlayChange', handler);
  }, []);

  // Hide when the End-of-Day "Route Complete!" stats dialog is shown
  const [isEodDialogOpen, setIsEodDialogOpen] = useState(false);
  useEffect(() => {
    const handler = (e) => setIsEodDialogOpen(!!e?.detail?.open);
    window.addEventListener('eodDialogStateChange', handler);
    return () => window.removeEventListener('eodDialogStateChange', handler);
  }, []);

  // Tab is always visible — no hiding in any context.
  // (Delivery form relocate on mobile is handled by the form header itself.)
  const deliveryFormRelocateActive = isDeliveryFormOpen && isMobileViewport;

  // ── Side tab position — sits just above the MapCycleFAB, attached to the screen's right edge ────
  // Tracks the FAB's vertical position dynamically (it moves when stop cards expand/collapse,
  // immersive mode toggles, etc.) but stays pinned to right:0 (the actual screen edge),
  // never the FAB's own right edge.
  // Anchor model (owner spec Nov 10 2026): the tab belongs UNDER a top panel, never
  // above the map-cycle FAB. Normal dashboard → just below the stats panel (cards +
  // driver legend). Immersive mode → the stats panel slides up off-screen while the
  // immersive top overlay takes its place, so the tab slides up with it and sits just
  // below THAT panel. The space above the FAB is reserved for the flashlight FAB.
  // mode 'panel' positions from the top edge, mode 'fab' is the last-resort fallback
  // on pages with no panel at all.
  // Owner report Nov 10 2026 (9th request): "it seems to be placing the AI
  // assistant tab before the stats panel parent container has been rendered. We
  // need to wait to render the AI assistant tab." The tab is now held invisible
  // until a real anchor has been measured, and the pre-measure default is a TOP
  // position (never the old 50% / above-FAB spot), so a slow dashboard can only
  // ever make the tab appear late, not appear in the wrong place.
  const [guideAnchor, setGuideAnchor] = useState({ mode: 'panel', top: '76px' });
  const [guideAnchorReady, setGuideAnchorReady] = useState(false);

  useEffect(() => {
    // PERF FIX (Oct 21 2026, owner: entire app glitchy; maps jittery when
    // panning/zooming on Dashboard AND Route Viewer). The old 250ms poll called
    // getBoundingClientRect on EVERY tick — a forced synchronous reflow of the
    // whole page. While Leaflet is animating a pan/zoom the layout is constantly
    // dirty, so each forced reflow recomputed the entire dashboard tree mid-frame
    // → visible map stutter, app-wide (GuideAssistant is mounted in Layout, so
    // it ran on every page). Three changes:
    //   1. Measure on the idle queue (requestIdleCallback, 700ms deadline) so
    //      the browser schedules it between animation frames, never inside one.
    //   2. Skip entirely while the user is actively interacting with the map
    //      (window._userMapControlUntil — the same gate DeliveryMap uses). The
    //      FAB does not move during a map pan anyway; the first tick after the
    //      interaction settles catches any real position change.
    //   3. Poll every 500ms instead of 250ms (the tab visually tracks FAB phase
    //      changes; 500ms is imperceptible for a side-tab position).
    let idleId = null;
    // One-shot diagnostic (console.warn survives the production build, log/info
    // do not) so a device that still shows the tab in the wrong place tells us
    // which anchor it picked instead of guessing.
    let lastAnchorKey = '';
    const applyAnchor = (next, source) => {
      const key = `${next.mode}:${next.top || next.bottom}`;
      if (key !== lastAnchorKey) {
        lastAnchorKey = key;
        console.debug('[GuideTab] anchor', source, key);
      }
      setGuideAnchor(next);
      if (source !== 'default') setGuideAnchorReady(true);
    };
    const compute = () => {
      idleId = null;
      if ((window._userMapControlUntil || 0) > Date.now()) return;
      // A panel qualifies as the anchor only while it is actually on screen. The
      // stats wrapper is translated -100% in immersive mode, so its measured bottom
      // goes negative and it drops out; the immersive overlay then wins. Measuring
      // beats reading flags here because the slide is a CSS transform, not a mount.
      const panelBottom = (selector) => {
        const el = document.querySelector(selector);
        if (!el || el.offsetParent === null) return null;
        const rect = el.getBoundingClientRect();
        if (rect.height <= 0) return null;
        if (rect.bottom <= 8 || rect.bottom >= window.innerHeight - 40) return null;
        return rect.bottom;
      };

      // Immersive overlay first (it is the only top panel on screen in that mode).
      const immersiveBottom = panelBottom('[data-immersive-top-panel="true"]');
      if (immersiveBottom !== null) {
        applyAnchor({ mode: 'panel', top: `${immersiveBottom + 6}px` }, 'immersive');
        return;
      }

      // PLACEMENT RULE (owner spec, final): on NARROW screens the tab sits 6px
      // BELOW the stats cards + driver legend container, i.e. right under the
      // "Robert / Sharuk / Anna / Erin" legend row. On WIDE screens it keeps the
      // position the owner confirmed as correct.
      //
      // Why the earlier attempts landed in the wrong place: the position was
      // measured off the stats panel WRAPPER ([data-stats-panel]), which is an
      // absolutely positioned, full-height layer inside the map area. Its bottom
      // is near the bottom of the screen, so "6px below the panel" put the tab
      // down by the FABs, and its top put the tab on top of the cards. The
      // legend row ([data-stats-legend]) is a real content element, so it gives
      // the true bottom of the stats + legend block on any screen size.
      const rectOf = (selector) => {
        const el = document.querySelector(selector);
        if (!el || el.offsetParent === null) return null;
        const rect = el.getBoundingClientRect();
        if (rect.height <= 0) return null;
        return rect;
      };

      const narrowScreen = window.innerWidth < 850;
      const legendRect = rectOf('[data-stats-legend="true"]');
      const statsRect = rectOf('[data-stats-panel="true"]');

      if (narrowScreen && legendRect && legendRect.bottom > 0) {
        const top = Math.min(Math.round(legendRect.bottom + 6), Math.round(window.innerHeight * 0.72));
        applyAnchor({ mode: 'panel', top: `${top}px` }, 'below-legend');
        return;
      }

      if (!narrowScreen && statsRect && statsRect.top > 0) {
        applyAnchor({ mode: 'panel', top: `${Math.round(statsRect.top + 6)}px` }, 'top-of-stats');
        return;
      }

      // Phone with no legend row (finished date, no drivers): fall back to the
      // panel top so the tab stays in the upper part of the screen.
      if (statsRect && statsRect.top > 0) {
        applyAnchor({ mode: 'panel', top: `${Math.round(statsRect.top + 6)}px` }, 'stats-fallback');
        return;
      }

      // No stats panel on this page (Route Viewer, admin pages): use the header
      // edge so the tab still reads as pinned to the top.
      const headerEl = document.querySelector('header.mobile-header');
      if (headerEl && headerEl.offsetParent !== null) {
        const hRect = headerEl.getBoundingClientRect();
        if (hRect.height > 0 && hRect.bottom > 0 && hRect.bottom < window.innerHeight * 0.5) {
          applyAnchor({ mode: 'panel', top: `${Math.round(hRect.bottom + 6)}px` }, 'under-header');
          return;
        }
      }

      if (!narrowScreen) {
        applyAnchor({ mode: 'panel', top: '16px' }, 'top-fixed');
        return;
      }

      applyAnchor({ mode: 'panel', top: '76px' }, 'default');
    };
    const schedule = () => {
      if (idleId !== null) return;
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(compute, { timeout: 700 });
      } else {
        compute();
      }
    };

    schedule();
    // Safety valve: if nothing measurable ever shows up, reveal the tab at the
    // top default rather than leaving it invisible forever.
    const revealTimer = setTimeout(() => setGuideAnchorReady(true), 4000);
    // Poll for FAB position changes — the FAB moves dynamically with stop card state
    const interval = setInterval(schedule, 500);
    window.addEventListener('resize', schedule);
    window.addEventListener('orientationchange', schedule);

    return () => {
      clearTimeout(revealTimer);
      clearInterval(interval);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('orientationchange', schedule);
      if (idleId !== null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId);
      }
    };
  }, []);

  // ── Determine current page and role ───────────────────────────────
  const currentPageName = useMemo(() => {
    const path = location.pathname.replace(/^\//, '');
    return path || 'Dashboard';
  }, [location.pathname]);

  const userRole = useMemo(() => {
    if (!currentUser) return 'driver';
    if (isAppOwner(currentUser)) return 'admin';
    return getPrimaryRole(currentUser) || 'driver';
  }, [currentUser]);

  // Today0027s date for patient queries and delivery lookups
  const todayStr = new Date().toLocaleDateString("en-CA");
  const pageContext = PAGE_CONTEXT[currentPageName] || null;
  const pageTips = pageContext ? PAGE_TIPS[pageContext.tips] || [] : [];

  // ── Daily greeting logic ──────────────────────────────────────────
  const [hasShownDailyGreeting, setHasShownDailyGreeting] = useState(() => {
    try {
      const stored = localStorage.getItem(DAILY_GREETING_KEY);
      const today = edmontonTodayKey();
      return stored === today;
    } catch { return false; }
  });

  const getLocalDateString = useCallback((date) => {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }, []);

  const generateDailyGreeting = useCallback(() => {
    const today = getLocalDateString(new Date());
    const roleLabel = userRole === 'admin' ? 'admin' : userRole === 'dispatcher' ? 'dispatcher' : 'driver';
    const hour = new Date().getHours();
    const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
    const quote = MOTIVATIONAL_QUOTES[Math.floor(Math.random() * MOTIVATIONAL_QUOTES.length)];

    if (userRole === 'driver') {
      // Count pending stops for today
      const myDeliveries = (appDeliveries || []).filter((d) =>
        d && d.delivery_date === today &&
        d.driver_id === currentUser?.id &&
        !['completed', 'returned', 'cancelled'].includes(d.status)
      );
      const count = myDeliveries.length;
      const completed = (appDeliveries || []).filter((d) =>
        d && d.delivery_date === today &&
        d.driver_id === currentUser?.id &&
        d.status === 'completed'
      ).length;

      let msg = `${greeting}! ☀️\n\n`;
      if (count > 0) {
        msg += `You have **${count} stop${count !== 1 ? 's' : ''}** lined up for today`;
        if (completed > 0) msg += ` (${completed} already completed ✅)`;
        msg += `.\n\n`;
      } else {
        msg += `No pending stops for today. Enjoy the lighter day! 😊\n\n`;
      }
      msg += `💪 \"${quote}\"`;
      return [{ text: msg, actions: [] }];
    }

    if (userRole === 'dispatcher' || userRole === 'admin') {
      // Get projected deliveries for today
      const predictions = getLocalDeliveryPredictions({
        currentUser,
        stores: appStores,
        patients: appPatients,
        allDeliveries: appDeliveries,
        selectedDate: today,
        scheduledDriverMap: {},
      });

      // Count active deliveries scoped to this user's visible stores
      const myStoreIds = new Set(currentUser?.store_ids || []);
      const isAdminRole = userRole === 'admin';
      const todaysDeliveries = (appDeliveries || []).filter((d) =>
        d && d.delivery_date === today &&
        (isAdminRole || myStoreIds.has(d.store_id)) &&
        !['completed', 'returned', 'cancelled'].includes(d.status)
      );

      let msg = `${greeting}! ☀️\n\n`;
      msg += `**Today's Overview:**\n`;
      msg += `• ${todaysDeliveries.length} active delivery${todaysDeliveries.length !== 1 ? 's' : ''} in progress\n`;
      msg += `• ${predictions.length} projected delivery${predictions.length !== 1 ? 's' : ''} from recurring schedules\n\n`;

      if (predictions.length > 0) {
        msg += `**Potential deliveries to add:**\n`;
        const top = predictions.slice(0, 5);
        for (const p of top) {
          const store = (appStores || []).find((s) => s.id === p.store_id);
          const storeName = store?.name || store?.abbreviation || 'Unknown store';
          msg += `• ${p.patient_name} — ${storeName} (${p.reason})\n`;
        }
        if (predictions.length > 5) {
          msg += `• ...and ${predictions.length - 5} more\n`;
        }
        msg += `\n💪 \"${quote}\"`;

        return [{
          text: msg,
          actions: [
            { label: '📅 Add To Route', type: 'open_add_to_route' },
            { label: 'Dismiss', type: 'dismiss' },
          ],
        }];
      } else {
        msg += `No new projected deliveries for today.\n\n💪 \"${quote}\"`;
        return [{ text: msg, actions: [] }];
      }
    }

    return [{ text: `${greeting}! 💪 \"${quote}\"`, actions: [] }];
  }, [userRole, currentUser, appDeliveries, appPatients, appStores, getLocalDateString]);

  const markDailyGreetingShown = useCallback(() => {
    try {
      const today = edmontonTodayKey();
      localStorage.setItem(DAILY_GREETING_KEY, today);
      setHasShownDailyGreeting(true);
    } catch { /* ignore */ }
  }, []);



  // ── Determine whether there is a current isNextDelivery for the active scope ──
  // Patient Info quick action only makes sense when a next delivery is flagged.
  const hasActiveNextDelivery = useMemo(() => {
    if (!appDeliveries || !currentUser) return false;
    const roles = currentUser.app_roles || [];
    const isAdmin = roles.includes('admin');
    const isDispatcher = roles.includes('dispatcher') && !isAdmin;
    const isDriver = !isAdmin && !isDispatcher;
    const contextDriverId = dashboardCtx?.driverId || null;
    const contextDate = dashboardCtx?.deliveryDate || todayStr;

    const effectiveDriverId = contextDriverId && contextDriverId !== 'all'
      ? contextDriverId
      : isDriver ? currentUser?.id : null;

    return appDeliveries.some(d =>
      d && d.delivery_date === contextDate &&
      d.patient_id &&
      d.isNextDelivery === true &&
      !['completed', 'returned', 'cancelled', 'failed'].includes(d.status) &&
      (effectiveDriverId ? d.driver_id === effectiveDriverId : true)
    );
  }, [appDeliveries, currentUser, dashboardCtx, todayStr]);

  // ── Role-filtered quick actions ──────────────────────────────────
  const visibleQuickActions = useMemo(() => {
    // Hide Patient Info when there's no current isNextDelivery for the active scope
    const ids = ((role) => {
      if (role === 'driver') {
        return ['start_route', 'collect_cod', 'upload_docs', 'manage_schedule', 'patient_info', 'getting_started'];
      }
      if (role === 'dispatcher') {
        return ['create_delivery', 'create_patient', 'patient_info', 'getting_started'];
      }
      return QUICK_ACTIONS.map(a => a.id); // Admin sees all
    })(userRole);

    const filtered = ids.filter(id => id !== 'patient_info' || hasActiveNextDelivery);
    return QUICK_ACTIONS.filter(a => filtered.includes(a.id));
  }, [userRole, hasActiveNextDelivery]);

  // ── Show pulse animation for new users ───────────────────────────
  const [showPulse, setShowPulse] = useState(!hasSeenIntro);

  // ── Persist conversation ──────────────────────────────────────────
  useEffect(() => {
    if (messages.length > 0) {
      try {
        localStorage.setItem(CONVERSATION_KEY, JSON.stringify(messages.slice(-20)));
      } catch { /* ignore */ }
    }
  }, [messages]);

  // ── Restore conversation on mount ────────────────────────────────
  useEffect(() => {
    try {
      const saved = localStorage.getItem(CONVERSATION_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          setMessages(parsed);
          setShowQuickActions(false);
        }
      }
    } catch { /* ignore */ }
  }, []);

  // ── Auto-open on first app load of the day ──────────────────────
  useEffect(() => {
    // Only fire on mount (empty deps). Check if daily greeting already shown.
    if (hasShownDailyGreeting) return;

    // If there's a restored conversation from a previous session, don't
    // auto-open — the user can open the guide manually.
    try {
      const saved = localStorage.getItem(CONVERSATION_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return;
      }
    } catch { /* ignore */ }

    // OWNER RULE (Nov 30 2026): the AI window opens LAST on a first run. The
    // guide used to open on an 800 ms timer, so on a fresh device it painted
    // over the Device Registration form (its panel is z 10060, above every
    // dialog) and the owner had to dismiss it to register. It now waits for
    // firstRunGate: device registration handled, then city selection and the
    // notification / PWA install prompts answered, then this window.
    let opened = false;
    const tryOpen = () => {
      if (opened || isOpen) return true;
      // Opened by hand this session (button / openGuideAssistant) — never barge in.
      if (window.__rxGuideManuallyOpened) { opened = true; return true; }
      if (!isFirstRunSetupComplete()) return false;
      opened = true;
      setIsOpen(true);
      setShowPulse(false);
      try { localStorage.setItem(STORAGE_KEY, 'true'); } catch { /* ignore */ }
      setHasSeenIntro(true);

      const greetingMessages = generateDailyGreeting();
      for (const msg of greetingMessages) {
        addBotMessage(msg.text, msg.actions);
      }
      markDailyGreetingShown();
      if (!greetingMessages.some((m) => m.actions && m.actions.length > 0)) {
        setShowQuickActions(true);
      }
      return true;
    };

    // Poll while a blocking first-run step is still open (cheap, no timers per
    // step), plus react instantly when a surface reports it finished.
    let timer = null;
    const onStep = () => { if (tryOpen() && timer) { clearInterval(timer); timer = null; } };
    window.addEventListener(FIRST_RUN_EVENT, onStep);
    timer = setInterval(onStep, 1200);
    // Give the map a moment before the first attempt so data has loaded.
    const kick = setTimeout(onStep, 800);

    return () => {
      clearTimeout(kick);
      if (timer) clearInterval(timer);
      window.removeEventListener(FIRST_RUN_EVENT, onStep);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Auto-scroll to bottom ────────────────────────────────────────
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, showQuickActions]);

  // ── Add a bot message ────────────────────────────────────────────
  const addBotMessage = useCallback((text, actions = [], actionProposal = null) => {
    setMessages(prev => [...prev, {
      id: `bot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'bot',
      text,
      actions,
      // A validated write-action proposal from RxAssist. It is inert until the
      // user taps Apply: the model never writes, this panel does, through the
      // same update path a hand edit uses.
      actionProposal,
      timestamp: Date.now(),
    }]);
  }, []);

  // ── Add a user message ───────────────────────────────────────────
  const addUserMessage = useCallback((text, imageUrl = null) => {
    setMessages(prev => [...prev, {
      id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      text,
      // OWNER REQUEST (Dec 21 2026): the screenshot the user attached stays in
      // the transcript so they can see exactly what they asked about.
      imageUrl: imageUrl || null,
      timestamp: Date.now(),
    }]);
  }, []);

  // ── Start a guided flow ──────────────────────────────────────────
  const startFlow = useCallback((flowId) => {
    const flow = FLOWS[flowId];
    if (!flow) return;
    setActiveFlow(flowId);
    setCurrentStepId(flow.steps[0].id);
    setShowQuickActions(false);
    setShowTips(false);
    addBotMessage(flow.steps[0].bot, flow.steps[0].actions || []);
  }, [addBotMessage]);

  // ── Navigate to a step within a flow ──────────────────────────────
  const goToStep = useCallback((stepId) => {
    const flow = activeFlow ? FLOWS[activeFlow] : null;
    if (!flow) return;
    const step = flow.steps.find(s => s.id === stepId);
    if (step) {
      setCurrentStepId(stepId);
      addBotMessage(step.bot, step.actions || []);
    }
  }, [activeFlow, addBotMessage]);

  // ── Patient pool scoped to role (must be before handleAction) ─────
  // Wrapped in useCallback so it's callable as getAllowedPatients() (matches
  // all call sites) while keeping deps stable across renders.
  const getAllowedPatients = useCallback(() => {
    if (!appPatients || !currentUser) return [];
    const userRole = isAppOwner(currentUser) ? 'admin' : getPrimaryRole(currentUser) || 'driver';
    if (userRole === 'admin') return appPatients;
    if (userRole === 'dispatcher') {
      const myStoreIds = new Set(currentUser?.store_ids || []);
      if (myStoreIds.size === 0) return [];
      return appPatients.filter(p => p && myStoreIds.has(p.store_id));
    }
    // Driver: patients from stores they have deliveries for
    const myStoreIds = new Set();
    for (const d of (appDeliveries || [])) {
      if (d && d.driver_id === currentUser?.id && d.store_id) {
        myStoreIds.add(d.store_id);
      }
    }
    if (myStoreIds.size === 0) return [];
    return appPatients.filter(p => p && myStoreIds.has(p.store_id));
  }, [appPatients, currentUser, appDeliveries]);

  // ── Handle user input ────────────────────────────────────────────────────────
  // ── Patient info lookup ──────────────────────────────────────────
  const handlePatientQuery = useCallback((queryResult) => {
    const userRole = currentUser ? (isAppOwner(currentUser) ? 'admin' : getPrimaryRole(currentUser) || 'driver') : 'driver';
    const isDriver = userRole === 'driver';
    const isDispatcher = userRole === 'dispatcher';
    const isAdmin = userRole === 'admin';

    // Drivers, dispatchers, and admins can use patient lookup
    if (!isDriver && !isDispatcher && !isAdmin) {
      addBotMessage("Patient lookups are available for drivers, dispatchers, and admins only.", []);
      setShowQuickActions(true);
      return;
    }

    let patient = null;
    let delivery = null;
    let includeAdvice = false;

    if (queryResult.type === 'current') {
      // Read the active driver + selected date context from Dashboard
      const dashCtx = typeof window !== 'undefined' ? window.__currentDashboardContext : null;
      const contextDriverId = dashCtx?.driverId || null;
      const contextDate = dashCtx?.deliveryDate || todayStr;

      // Current delivery patient (the isNextDelivery for the selected route/date)
      const result = findCurrentDeliveryPatient(currentUser, appDeliveries, appPatients, contextDate, contextDriverId);
      if (!result) {
        addBotMessage(
          "You don't have an active delivery right now. Once you start a route, type **'info'** to get patient details for your next stop.",
          []
        );
        setShowQuickActions(true);
        return;
      }
      if (result.routeComplete) {
        addBotMessage(
          "✅ **Route complete!** All deliveries for today have been finished. Great work! If you need to look up a specific patient, type their name.",
          []
        );
        setShowQuickActions(true);
        return;
      }
      patient = result.patient;
      delivery = result.delivery;
      includeAdvice = isDriver || isAdmin;
    } else if (queryResult.patientId) {
      // Direct patient ID from disambiguation selection — verify it's in allowed set
      const allowedPatients = getAllowedPatients();
      patient = allowedPatients?.find(p => p?.id === queryResult.patientId);
      if (!patient) {
        addBotMessage("You don't have access to that patient's information. Only patients from your assigned stores/deliveries can be looked up.", []);
        setShowQuickActions(true);
        return;
      }
      // Try to find a current delivery for this patient
      const today = todayStr;
      const activeDelivery = (appDeliveries || []).find(d =>
        d && d.delivery_date === today &&
        d.patient_id === patient.id &&
        !['completed', 'returned', 'cancelled'].includes(d.status)
      );
      if (activeDelivery) {
        delivery = activeDelivery;
        includeAdvice = isDriver || isAdmin;
      }
    } else {
      // Named patient search — scoped to allowed patients for this role
      const allowedPatients = getAllowedPatients();
      const matches = findAllPatientsByName(queryResult.patientName, allowedPatients);
      if (matches.length === 0) {
        const scopeMsg = isDispatcher
          ? 'Only patients from your assigned stores can be searched.'
          : isDriver
          ? 'Only patients from stores you have deliveries for can be searched.'
          : '';
        addBotMessage(
          `I couldn't find a patient named "**${queryResult.patientName}**" in your accessible patients. ${scopeMsg} Could you double-check the spelling? You can also type **'info'** for your current delivery patient.`,
          []
        );
        setShowQuickActions(true);
        return;
      }
      if (matches.length > 1) {
        // Multiple matches — show disambiguation with store badges
        const disambiguationActions = matches.slice(0, 8).map(({ patient: p }) => {
          const store = appStores?.find(s => s?.id === p.store_id);
          const storeAbbr = store?.abbreviation || '';
          const storeColor = store?.color || '#666';
          return {
            label: p.full_name || 'Unknown',
            type: 'select_patient',
            patientId: p.id,
            badgeText: storeAbbr || undefined,
            badgeColor: storeAbbr ? storeColor : undefined,
          };
        });
        addBotMessage(
          `I found **${matches.length}** patients matching "**${queryResult.patientName}**". Which one are you looking for?`,
          disambiguationActions
        );
        return; // Wait for user to select
      }
      // Single match — proceed directly
      patient = matches[0].patient;
      const today = todayStr;
      const activeDelivery = (appDeliveries || []).find(d =>
        d && d.delivery_date === today &&
        d.patient_id === patient.id &&
        !['completed', 'returned', 'cancelled'].includes(d.status)
      );
      if (activeDelivery) {
        delivery = activeDelivery;
        includeAdvice = isDriver || isAdmin;
      }
    }

    // Find the store
    const store = delivery ? appStores?.find(s => s?.id === delivery.store_id) : null;

    // Find city admins for no-answer advice
    let cityAdmins = [];
    if (includeAdvice && currentUser?.city_id) {
      cityAdmins = (appDrivers || []).filter(u =>
        u && u.app_roles?.includes('admin') &&
        (u.city_id === currentUser.city_id || (u.city_ids && u.city_ids.includes(currentUser.city_id)))
      );
    }

    // Compute delivery stats
    const stats = getPatientDeliveryStats(patient.id, appDeliveries);

    // Build the response
    const response = buildPatientResponse({ patient, delivery, stats, store, cityAdmins, includeAdvice, deliveries: appDeliveries });
    addBotMessage(response, []);
    setShowQuickActions(true);
  }, [currentUser, appDeliveries, appPatients, appStores, appDrivers, addBotMessage, setShowQuickActions, getAllowedPatients]);

  // ── Handle action button clicks ──────────────────────────────────
  const handleAction = useCallback((action) => {
    if (!action) return;

    switch (action.type) {
      case 'next': {
        const flow = activeFlow ? FLOWS[activeFlow] : null;
        if (!flow) return;
        const currentIdx = flow.steps.findIndex(s => s.id === currentStepId);
        const nextStep = flow.steps[currentIdx + 1];
        if (nextStep) {
          goToStep(nextStep.id);
        } else {
          addBotMessage("That's all for this guide! Is there anything else you'd like help with?");
          setActiveFlow(null);
          setCurrentStepId(null);
          setShowQuickActions(true);
        }
        break;
      }
      case 'jump': {
        goToStep(action.target);
        break;
      }
      case 'restart': {
        if (activeFlow) startFlow(activeFlow);
        break;
      }
      case 'end': {
        addBotMessage("You're all set! 👍 Feel free to ask if you need more help. I'm always here.");
        setActiveFlow(null);
        setCurrentStepId(null);
        setShowQuickActions(true);
        break;
      }
      case 'flow': {
        addUserMessage(action.label || action.target);
        startFlow(action.target);
        break;
      }
      case 'navigate': {
        if (action.page) {
          window.location.hash = `/${action.page}`;
          addBotMessage(`Taking you to the ${action.page} page...`);
        }
        break;
      }
      case 'open_add_to_route': {
        // Close the guide panel first
        setIsOpen(false);
        // Fire the event immediately — Dashboard listener opens the form in-place,
        // Deliveries page listener also handles it if we're already there.
        // We do NOT navigate away on mobile (stay on Dashboard).
        const currentPath = window.location.hash.replace('#', '') || '/';
        const isOnDashboard = currentPath === '/' || currentPath.startsWith('/Dashboard');
        if (!isOnDashboard) {
          // Only navigate if we're on a different page
          navigate('/Deliveries');
          setTimeout(() => {
            window.dispatchEvent(new CustomEvent('rxdeliver_open_add_to_route'));
          }, 600);
        } else {
          // Already on Dashboard — fire event immediately, form opens in-place
          window.dispatchEvent(new CustomEvent('rxdeliver_open_add_to_route'));
        }
        break;
      }
      case 'dismiss': {
        setShowQuickActions(true);
        break;
      }
      case 'select_patient': {
        // Disambiguation selection — look up the specific patient
        if (action.patientId) {
          const selected = appPatients?.find(p => p?.id === action.patientId);
          if (selected) {
            addUserMessage(action.label || selected.full_name);
            setShowQuickActions(false);
            setTimeout(() => handlePatientQuery({ type: 'named', patientName: selected.full_name, patientId: selected.id }), 300);
          } else {
            addBotMessage("I couldn't find that patient. They may have been removed.");
          }
        }
        break;
      }
      default:
        break;
    }
  }, [activeFlow, currentStepId, goToStep, startFlow, addBotMessage, addUserMessage, navigate, appPatients, handlePatientQuery]);

  // ── RxAssist (AI) ask — context hints are ids matched locally; the backend
  // re-validates scope server-side before fetching anything. Falls back to
  // scripted topics when the AI is offline, timing out (30s), or capped.
  const SCRIPTED_FALLBACK = "I'm not sure about that specific question, but I can help you with:\n\n• Creating deliveries or patients\n• Starting your route\n• Collecting COD payments\n• Uploading documents\n• Learning the app\n• **Patient info** — type 'info' for your current delivery patient, or just type a patient's name\n\nTry one of the quick actions below, or ask me about one of these topics!";

  const handleAiAsk = useCallback(async (text, hints = {}, opts = {}) => {
    const quiet = !!(opts && opts.quietFallback);
    // If the AI just failed, don't make the driver wait another 30s timeout —
    // serve scripted answers instantly for a 2-minute cooldown window.
    if (isRxAssistLikelyUnavailable()) {
      if (quiet) return false;
      addBotMessage(`RxAssist is offline right now.\n\n${SCRIPTED_FALLBACK}`);
      setShowQuickActions(true);
      return false;
    }
    setShowQuickActions(false);
    setIsAiThinking(true);
    let res = null;
    try {
      // Date hint — lets schedule questions ("who is scheduled today?") resolve
      // against the date the user is actually viewing on the dashboard.
      const dashCtx = typeof window !== 'undefined' ? window.__currentDashboardContext : null;
      res = await askRxAssist({
        question: text,
        page: pageContext?.label || currentPageName,
        date: dashCtx?.deliveryDate || undefined,
        ...hints,
      });
    } catch { res = { unavailable: true, message: 'RxAssist is unavailable right now.' }; }
    setIsAiThinking(false);

    if (res && res.reply) {
      let replyText = res.reply;
      if (res.escalation) {
        replyText += `\n\n📮 I've flagged this to Robert for you (${res.escalation.category.replace('_', ' ')}, ${res.escalation.priority} priority).`;
        notifyOwnerOfEscalation(res.escalation, currentUser);
      }
      if (res.action) {
        addBotMessage(replyText, [], res.action);
      } else {
        addBotMessage(replyText);
      }
      setShowQuickActions(true);
      return true;
    }

    // Graceful fallback: scripted guide answers
    if (res?.capped) {
      // Cap message is actionable — always show it, then scripted topics
      addBotMessage(res.message + `\n\n${SCRIPTED_FALLBACK}`);
    } else if (quiet) {
      // Caller renders the scripted fallback chain itself (no duplicate message)
      return false;
    } else {
      addBotMessage(`${res?.message || 'RxAssist is unavailable right now.'}\n\n${SCRIPTED_FALLBACK}`);
    }
    setShowQuickActions(true);
    return false;
  }, [pageContext, currentPageName, addBotMessage, setShowQuickActions, currentUser]);

  // ── Write-action confirm ────────────────────────────────────────────────
  // RxAssist can only PROPOSE a stop-data change. This is where it happens, and
  // only on a tap. Delivery fields go through updateDeliveryLocal so the write
  // takes the same path, offline queue and broadcast as a hand edit; patient
  // fields are a plain entity update. Every outcome closes the audit row.
  const handleActionProposal = useCallback(async (msg, decision) => {
    const proposal = msg?.actionProposal;
    if (!proposal || proposal.resolved) return;
    const mark = (state) => setMessages(prev => prev.map(m => (
      m.id === msg.id ? { ...m, actionProposal: { ...m.actionProposal, resolved: state } } : m
    )));

    if (decision !== 'apply') {
      mark('cancelled');
      resolveRxAssistAction(proposal, 'cancelled', 'User cancelled');
      addBotMessage('Cancelled. Nothing was changed.');
      return;
    }

    const value = proposal.type === 'cod_amount' ? Number(proposal.after) : proposal.after;
    mark('pending');

    // Duty status goes through the app's own toggle so its three guards decide:
    // a flip inside 60 seconds is ignored, ending a break inside 15 minutes asks
    // first, and going off duty mid-route is blocked. The bridge resolves true
    // only when the status actually changed, so this never claims a refused one.
    if (proposal.target_type === 'AppUser') {
      const bridge = typeof window !== 'undefined' ? window.__rxDriverStatusChange : null;
      if (!bridge) {
        mark('failed');
        resolveRxAssistAction(proposal, 'failed', 'No duty control on this device');
        addBotMessage('I cannot change duty status on this device. Use the status button on the dashboard.');
        return;
      }
      const result = await bridge(proposal.after);
      if (result?.ok) {
        mark('applied');
        resolveRxAssistAction(proposal, 'applied', `${proposal.field}: "${proposal.before}" -> "${proposal.after}"`);
        addBotMessage(`Done. You are now ${String(proposal.after).replace('_', ' ')}.`);
      } else {
        mark('failed');
        resolveRxAssistAction(proposal, 'failed', 'Guard or timeout refused the change');
        addBotMessage('That change did not go through. The app refused it, so check the message on the status button, or the route may be mid-run.');
      }
      return;
    }

    // ── Stop actions (v2.52.011) ─────────────────────────────────────────
    // Start, Complete and Fail are NOT status writes. They run through this
    // card's own handlers, because those stamp actual_delivery_time, COD
    // collection, breadcrumbs, km and payroll. A plain update would finish the
    // stop on screen and quietly skip everything payroll depends on.
    const STOP_METHODS = {
      stop_start: 'start',
      stop_complete: 'complete',
      stop_fail: 'fail',
      stop_retry: 'retry',
      stop_restart: 'restart',
      stop_return: 'return',
      stop_delete: 'delete',
    };
    if (STOP_METHODS[proposal.type]) {
      const registry = typeof window !== 'undefined' ? window.__rxStopActions : null;
      const card = registry ? registry[proposal.target_id] : null;
      if (!card) {
        mark('failed');
        resolveRxAssistAction(proposal, 'failed', 'Stop card not mounted');
        addBotMessage(`I can only do that from the stop card itself, and ${proposal.target_label} is not on screen. Open the route and ask me again.`);
        return;
      }

      // Fail needs a reason, and Delete is destructive: both open the card's own
      // dialog so the driver sees and supplies what the write actually needs.
      if (proposal.type === 'stop_fail' || proposal.type === 'stop_delete') {
        try {
          if (proposal.type === 'stop_fail') card.fail(proposal.after === 'cancelled' ? 'cancelled' : 'failed');
          else card.delete();
          mark('applied');
          resolveRxAssistAction(proposal, 'handed_off', proposal.type === 'stop_fail' ? 'Failure reason dialog opened' : 'Delete dialog opened');
          addBotMessage(proposal.type === 'stop_fail'
            ? `${proposal.target_label} is open for the reason. Pick why it failed and confirm there, and it is recorded with its times and COD.`
            : `${proposal.target_label} is open to delete. Check what goes with it (a pickup takes its pending stops, a COD stop removes its Square item), then confirm there.`);
        } catch (e) {
          mark('failed');
          resolveRxAssistAction(proposal, 'failed', String(e?.message || e));
          addBotMessage(`I could not open that dialog: ${e?.message || 'unknown error'}.`);
        }
        return;
      }

      const want = proposal.after;
      try {
        await card[STOP_METHODS[proposal.type]]();
      } catch (e) {
        mark('failed');
        resolveRxAssistAction(proposal, 'failed', String(e?.message || e));
        addBotMessage(`That did not go through: ${e?.message || 'the card refused it'}. Nothing was changed.`);
        return;
      }

      // The handler sets state and returns, so confirm the status really moved
      // instead of assuming it did.
      const seen = await new Promise((resolve) => {
        const startedAt = Date.now();
        const tick = () => {
          const now = (typeof window !== 'undefined' && window.__rxStopActions?.[proposal.target_id]?.status) || '';
          if (now === want) return resolve(now);
          if (Date.now() - startedAt > 12000) return resolve(now);
          setTimeout(tick, 250);
        };
        tick();
      });
      if (seen === want) {
        mark('applied');
        resolveRxAssistAction(proposal, 'applied', `status: "${proposal.before}" -> "${proposal.after}"`);
        addBotMessage(`Done. ${proposal.target_label} is now ${String(want).replace('_', ' ')}.`);
      } else {
        mark('failed');
        resolveRxAssistAction(proposal, 'failed', `Status stayed "${seen || 'unknown'}"`);
        addBotMessage(`The card did not change status. It may still be working, or another action is running. Check ${proposal.target_label} before asking again.`);
      }
      return;
    }

    try {
      if (proposal.target_type === 'Patient') {
        await base44.entities.Patient.update(proposal.target_id, { [proposal.field]: value });
      } else {
        await updateDeliveryLocal(proposal.target_id, { [proposal.field]: value });
      }
      mark('applied');
      resolveRxAssistAction(proposal, 'applied', `${proposal.field}: "${proposal.before}" -> "${proposal.after}"`);
      addBotMessage(`Done. ${proposal.label} on ${proposal.target_label} is now ${proposal.after || '(blank)'}.`);
    } catch (e) {
      mark('failed');
      resolveRxAssistAction(proposal, 'failed', String(e?.message || e));
      addBotMessage(`I could not make that change: ${e?.message || 'the save failed'}. Nothing was changed.`);
    }
  }, [addBotMessage]);

  // ── Screenshot attachment (owner request Dec 21 2026) ─────────────
  // The picked file is uploaded to the app's file store and only the resulting
  // URL travels to the proxy, exactly like the prescription scanner does, so the
  // phone never posts a multi-megabyte body through the function gateway.
  const [pendingImage, setPendingImage] = useState(null);
  const [imageUploading, setImageUploading] = useState(false);
  const fileInputRef = useRef(null);

  const handlePickImage = useCallback(async (event) => {
    const file = event?.target?.files?.[0];
    if (event?.target) event.target.value = '';
    if (!file) return;
    if (!String(file.type || '').startsWith('image/')) {
      addBotMessage('That file is not an image. Attach a screenshot or a photo (PNG or JPG).');
      return;
    }
    setImageUploading(true);
    try {
      const uploaded = await base44.integrations.Core.UploadFile({ file });
      const url = uploaded?.file_url || uploaded?.file_uri || null;
      if (!url) throw new Error('no file url');
      setPendingImage({ url, name: file.name || 'screenshot' });
    } catch (err) {
      addBotMessage(`I could not attach that image (${err?.message || 'upload failed'}). Try again.`);
    } finally {
      setImageUploading(false);
    }
  }, [addBotMessage]);

  const handleSend = useCallback(async () => {
    const text = inputValue.trim();
    const shot = pendingImage?.url || null;
    // OWNER REQUEST (Dec 21 2026): "users can upload images and somehow have the
    // assistant explain what the user is seeing on the screen". A screenshot goes
    // straight to RxAssist: the local patient/intent matchers below answer from
    // route data and know nothing about what is on the screen, so they are
    // skipped whenever an image is attached. A screenshot with no typed question
    // is still a complete question.
    if (shot) {
      const question = text || 'What am I looking at on this screen?';
      addUserMessage(question, shot);
      setInputValue('');
      setPendingImage(null);
      setShowQuickActions(false);
      setIsQuickActionsCollapsed(true);
      await handleAiAsk(question, { imageUrl: shot });
      return;
    }
    if (!text) return;

    addUserMessage(text);
    setInputValue('');
    setShowQuickActions(false);
    setIsQuickActionsCollapsed(true);

    // ── Check for patient query FIRST (before generic intent matching) ──
    const patientQuery = detectPatientQuery(text);
    if (patientQuery) {
      // Check for "no answer" / "can't reach" triggers that add troubleshooting
      const lower = text.toLowerCase();
      const wantsNoAnswer = /no answer|no response|can.?t reach|can.?t contact|not home|not answering|no one home|nobody home|trouble reaching/.test(lower);

      // If it's a current-delivery query with no-answer keywords, force advice
      if (patientQuery.type === 'current' && wantsNoAnswer) {
        setTimeout(async () => {
          // Temporarily set a flag — handlePatientQuery will include advice
          // We call it with a modified query result
          const userRole = currentUser ? (isAppOwner(currentUser) ? 'admin' : getPrimaryRole(currentUser) || 'driver') : 'driver';
          if (userRole !== 'driver' && userRole !== 'admin') {
            addBotMessage("No-answer troubleshooting is most useful for drivers on active deliveries. As a dispatcher, you can look up a patient by name instead!", []);
            setShowQuickActions(true);
            return;
          }
          const dashCtx2 = typeof window !== 'undefined' ? window.__currentDashboardContext : null;
          const result = findCurrentDeliveryPatient(currentUser, appDeliveries, appPatients, dashCtx2?.deliveryDate || todayStr, dashCtx2?.driverId || null);
          if (!result || result.routeComplete) {
            addBotMessage(result?.routeComplete ? "✅ Route complete — no active delivery to troubleshoot." : "You don't have an active delivery right now to troubleshoot.", []);
            setShowQuickActions(true);
            return;
          }
          // RxAssist first (scenario 1): it sees this delivery + patient history
          // (prior failed attempts, gate codes, leave-at instructions) and can
          // suggest a resolution. Falls back to the scripted advice below.
          const _aiOk = await handleAiAsk(text, {
            deliveryId: result.delivery?.id,
            patientId: result.patient?.id,
            storeId: result.delivery?.store_id,
          });
          if (_aiOk) return;
          const store = appStores?.find(s => s?.id === result.delivery.store_id);
          const cityAdmins = (appDrivers || []).filter(u =>
            u && u.app_roles?.includes('admin') &&
            (u.city_id === currentUser.city_id || (u.city_ids && u.city_ids.includes(currentUser.city_id)))
          );
          const stats = getPatientDeliveryStats(result.patient.id, appDeliveries);
          const response = buildPatientResponse({
            patient: result.patient,
            delivery: result.delivery,
            stats,
            store,
            cityAdmins,
            includeAdvice: true,
            deliveries: appDeliveries,
          });
          addBotMessage(response, []);
          setShowQuickActions(true);
        }, 300);
        return;
      }

      // Standard patient query
      setTimeout(() => handlePatientQuery(patientQuery), 300);
      return;
    }

    // ── AI-FIRST ROUTING (Sep 5 2026): free text goes to RxAssist FIRST.
    // The old keyword matcher (matchIntent) used loose substring matching —
    // common words ("new", "how to", "help", "route") matched scripted topics,
    // so nearly every typed question was answered by canned responses before
    // the LLM was ever consulted. Scripted flows still run instantly for
    // quick-action buttons; free-text only falls back to them when the AI is
    // unavailable/capped/offline.
    (async () => {
      const aiOk = await handleAiAsk(text, {}, { quietFallback: true });
      if (aiOk) return;
      // A question that asks the RECORDS something must never be answered with a
      // how-to tutorial (owner report Dec 24 2026: a COD amount search got the
      // "Collecting COD Payments" flow). Say plainly that the search did not run.
      if (looksLikeDataQuestion(text)) {
        addBotMessage("I couldn't run that search just now, so I won't guess. Please try the same question again in a minute. If it keeps happening, tell Robert.");
        setShowQuickActions(true);
        return;
      }
      // Scripted fallback chain (original behavior)
      const match = matchIntent(text);
      if (match) {
        if (match.action?.type === 'flow') {
          startFlow(match.action.target);
        } else {
          addBotMessage(match.response);
          setShowQuickActions(true);
        }
        return;
      }
      // Last resort: patient name match (scoped to allowed patients)
      const allowedPatients = getAllowedPatients();
      const patientMatches = findAllPatientsByName(text, allowedPatients);
      if (patientMatches.length > 0) {
        handlePatientQuery({ type: 'named', patientName: text });
        return;
      }
      addBotMessage(SCRIPTED_FALLBACK);
      setShowQuickActions(true);
    })();
  }, [inputValue, addUserMessage, addBotMessage, startFlow, handlePatientQuery, currentUser, appDeliveries, appPatients, appStores, appDrivers, getAllowedPatients, handleAiAsk]);

  // ── Handle quick action click ───────────────────────────────────
  const handleQuickAction = useCallback((actionId) => {
    setIsQuickActionsCollapsed(true);
    // Patient info quick action — triggers current delivery patient lookup
    if (actionId === 'patient_info') {
      addUserMessage('Patient Info');
      setShowQuickActions(false);
      setTimeout(() => handlePatientQuery({ type: 'current' }), 300);
      return;
    }
    const action = QUICK_ACTIONS.find(a => a.id === actionId);
    if (!action) return;
    addUserMessage(action.label);
    startFlow(actionId);
  }, [addUserMessage, startFlow, handlePatientQuery]);

  // ── Show contextual tip ──────────────────────────────────────────
  const handleShowTip = useCallback(() => {
    if (pageTips.length === 0) {
      addBotMessage("No specific tips for this page, but you can ask me about deliveries, patients, COD, or navigating the app!");
      return;
    }
    const tip = pageTips[pageTipIndex % pageTips.length];
    setPageTipIndex(prev => prev + 1);
    addBotMessage(`💡 Tip for ${pageContext?.label || 'this page'}:\n\n${tip}`);
    setShowTips(true);
  }, [pageTips, pageTipIndex, pageContext, addBotMessage]);

  // ── Open/close handler ───────────────────────────────────────────
  const handleOpen = useCallback(() => {
    window.__rxGuideManuallyOpened = true;
    setIsOpen(true);
    setShowPulse(false);
    try { localStorage.setItem(STORAGE_KEY, 'true'); } catch { /* ignore */ }
    setHasSeenIntro(true);

    // If no messages yet, show appropriate greeting
    if (messages.length === 0) {
      if (!hasShownDailyGreeting) {
        // First open of the day — show daily greeting
        const greetingMessages = generateDailyGreeting();
        for (const msg of greetingMessages) {
          addBotMessage(msg.text, msg.actions);
        }
        markDailyGreetingShown();
        // Show quick actions after the greeting (unless actions are present)
        if (!greetingMessages.some((m) => m.actions && m.actions.length > 0)) {
          setShowQuickActions(true);
        }
      } else {
        // Returning later same day — simple welcome
        addBotMessage(
          `Welcome back! 👋 How can I help you today?`,
          []
        );
        setShowQuickActions(true);
      }
    }

    setTimeout(() => inputRef.current?.focus(), 300);
  }, [messages.length, userRole, hasShownDailyGreeting, generateDailyGreeting, markDailyGreetingShown, addBotMessage]);

  // Keep the opener ref in sync with the latest handleOpen so the delivery form
  // header button can trigger it without a TDZ reference.
  handleOpenRef.current = handleOpen;

  const handleClose = useCallback(() => {
    setIsOpen(false);
  }, []);

  const handleClear = useCallback(() => {
    setMessages([]);
    setActiveFlow(null);
    setCurrentStepId(null);
    setShowQuickActions(true);
    setIsQuickActionsCollapsed(false);
    setShowTips(false);
    try { localStorage.removeItem(CONVERSATION_KEY); } catch { /* ignore */ }
    addBotMessage("Conversation cleared. How can I help you?", []);
  }, [addBotMessage]);

  // ── Keyboard handler ─────────────────────────────────────────────
  const handleKeyDown = useCallback((e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  }, [handleSend]);

  // Don't render if no user
  if (!currentUser) return null;

  return (
    <>
      {/* Collapsed Side Tab — always visible on the right edge */}
      <AnimatePresence>
        {!isOpen && guideAnchorReady && (
          <motion.div
            initial={{ x: 60, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: 60, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 260, damping: 20, opacity: { duration: 0.2, ease: 'easeInOut' } }}
            className={`fixed z-[10060] ease-in-out ${guideAnchorReady ? 'transition-[top,bottom] duration-500' : 'transition-none'}`}
            style={{
              ...(guideAnchor.mode === 'panel'
                ? { top: guideAnchor.top, bottom: 'auto' }
                : { bottom: guideAnchor.bottom, top: 'auto' }),
              right: 0,
              // Hold the tab invisible (and untappable) until a real anchor has
              // been measured, so it can never paint in a stale position while
              // the dashboard is still mounting. No slide animation on the first
              // reveal either.
              opacity: guideAnchorReady ? 1 : 0,
              pointerEvents: guideAnchorReady ? 'auto' : 'none',
            }}
            aria-hidden={!guideAnchorReady}
          >
            <button
              onClick={handleOpen}
              className="relative flex items-center justify-center px-1 py-2 shadow-lg hover:shadow-xl transition-all rounded-l-lg"
              style={{
                backgroundColor: 'var(--primary-color)',
                color: '#fff',
                writingMode: 'vertical-rl',
                textOrientation: 'mixed',
                minHeight: '40px',
              }}
              aria-label="Open AI assistant"
            >
              <span className="text-[10px] md:text-xs font-semibold tracking-wide whitespace-nowrap">AI</span>
              {showPulse && (
                <span className="absolute inset-0 rounded-l-lg animate-ping opacity-20" style={{ backgroundColor: 'var(--primary-color)' }} />
              )}
              {!hasSeenIntro && (
                <span className="absolute -top-1 -left-1 w-3 h-3 bg-red-500 rounded-full" style={{ boxShadow: '0 0 0 2px var(--bg-white)' }} />
              )}
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Chat Panel */}
      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ opacity: 0, x: 60, scale: 0.95 }}
            animate={{ opacity: 1, x: 0, scale: 1 }}
            exit={{ opacity: 0, x: 60, scale: 0.95 }}
            transition={{ type: 'spring', stiffness: 260, damping: 22 }}
            className="fixed inset-0 z-[10060] flex items-end justify-end pointer-events-none p-0 md:pr-4 md:pb-6"
          >
            {/* FIX (Sep 5 2026): previously positioned via top-1/2 + -translate-y-1/2 + a
                fixed h-[650px]/max-h-[80vh] pair — vh units measure the LARGEST possible
                viewport on mobile/tablet browsers (address bar hidden), so when the
                browser's own toolbar is visible the true visible area is shorter than
                50vh assumes. The "centered" box then sits lower than the real visual
                middle, pushing its bottom (the input box) off-screen and inaccessible.
                Anchoring with fixed inset-0 + flexbox alignment centers/bottoms the
                panel against the REAL visible viewport on every device, and max-h-full
                guarantees it can never exceed the available space in either direction. */}
            <div
              className="pointer-events-auto w-full md:w-[500px] h-[70dvh] md:h-auto md:max-h-[650px] max-h-full flex flex-col rounded-t-xl md:rounded-xl shadow-2xl overflow-hidden text-body" style={{ backgroundColor: 'var(--bg-white)', border: '1px solid var(--border-slate-200)' }}
            >
              {/* Header */}
              <div
                className="flex items-center justify-between px-4 py-3"
                style={{
                  borderBottom: '1px solid var(--border-slate-200)',
                  backgroundColor: 'var(--bg-slate-50)',
                }}
              >
                <div className="flex items-center gap-2">
                  <div
                    className="w-8 h-8 rounded-full flex items-center justify-center"
                    style={{ backgroundColor: 'var(--primary-color)', opacity: 0.9 }}
                  >
                    <Sparkles className="w-4 h-4" style={{ color: '#fff' }} />
                  </div>
                  <div>
                    <p className="text-sm font-semibold leading-none text-body">RxDeliver Guide</p>
                    <p className="text-xs mt-0.5 text-soft">Your app assistant</p>
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  {messages.length > 0 && (
                    <button
                      onClick={handleClear}
                      className="p-1.5 rounded-md transition-colors text-soft"
                      title="Clear conversation"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <button
                    onClick={handleClose}
                    className="p-1.5 rounded-md transition-colors text-soft"
                    title="Close"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Page context badge */}
              {pageContext && (
                <div
                  className="px-4 py-1.5 flex items-center gap-2"
                  style={{
                    borderBottom: '1px solid var(--border-slate-200)',
                    backgroundColor: 'var(--bg-slate-100)',
                  }}
                >
                  <Navigation className="w-3 h-3 text-soft" />
                  <span className="text-xs text-soft">On {pageContext.label}</span>
                  <button
                    onClick={handleShowTip}
                    className="ml-auto flex items-center gap-1 text-xs hover:underline"
                    style={{ color: 'var(--primary-color)' }}
                  >
                    <Lightbulb className="w-3 h-3" />
                    Tip
                  </button>
                </div>
              )}

              {/* Messages */}
              <div
                ref={scrollRef}
                className="flex-1 overflow-y-auto px-4 py-3 space-y-3"
                style={{ backgroundColor: 'var(--bg-slate-50)' }}
              >
                {messages.map((msg) => (
                  <MessageBubble key={msg.id} message={msg} onAction={handleAction} onActionProposal={handleActionProposal} />
                ))}

                {/* RxAssist typing indicator while the AI reply is pending */}
                {isAiThinking && (
                  <div className="flex justify-start">
                    <div
                      className="px-3.5 py-2.5 rounded-[18px] rounded-bl-[4px] flex items-center gap-1.5"
                      style={{ backgroundColor: 'var(--bg-white)', border: '1px solid var(--border-slate-200)' }}
                    >
                      <span className="text-sm" style={{ color: 'var(--text-slate-900)' }}>RxAssist is thinking</span>
                      <span className="flex gap-0.5 items-end pb-0.5">
                        <span className="w-1 h-1 rounded-full animate-pulse" style={{ backgroundColor: 'var(--text-slate-900)', opacity: 0.5 }} />
                        <span className="w-1 h-1 rounded-full animate-pulse" style={{ backgroundColor: 'var(--text-slate-900)', opacity: 0.5, animationDelay: '150ms' }} />
                        <span className="w-1 h-1 rounded-full animate-pulse" style={{ backgroundColor: 'var(--text-slate-900)', opacity: 0.5, animationDelay: '300ms' }} />
                      </span>
                    </div>
                  </div>
                )}
              </div>

              {/* Quick Actions — collapsible / minimizable */}
              {showQuickActions && (
                <div
                  className="px-3 py-2"
                  style={{
                    borderTop: '1px solid var(--border-slate-200)',
                    backgroundColor: 'var(--bg-white)',
                  }}
                >
                  {/* Collapse toggle header */}
                  <div
                    className="flex items-center justify-between mb-1 cursor-pointer select-none"
                    onClick={() => setIsQuickActionsCollapsed(prev => !prev)}
                  >
                    <span className="text-xs font-semibold text-soft">
                      Quick Actions
                    </span>
                    {isQuickActionsCollapsed ? (
                      <ChevronDown className="w-3.5 h-3.5 text-soft" />
                    ) : (
                      <ChevronUp className="w-3.5 h-3.5 text-soft" />
                    )}
                  </div>
                  {!isQuickActionsCollapsed && (
                    <div className="flex flex-wrap gap-1.5">
                      {visibleQuickActions.map((action) => (
                        <button
                          key={action.id}
                          onClick={() => handleQuickAction(action.id)}
                          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-full text-xs font-medium transition-colors text-body-2" style={{ backgroundColor: 'var(--bg-slate-100)', border: '1px solid var(--border-slate-200)' }}
                          onMouseEnter={e => {
                            e.currentTarget.style.backgroundColor = 'var(--bg-slate-200)';
                          }}
                          onMouseLeave={e => {
                            e.currentTarget.style.backgroundColor = 'var(--bg-slate-100)';
                          }}
                        >
                          <span className="text-xs">{action.icon}</span>
                          {action.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Input */}
              <div
                className="px-3 py-3"
                style={{
                  borderTop: '1px solid var(--border-slate-200)',
                  backgroundColor: 'var(--bg-white)',
                }}
              >
                {pendingImage && (
                  <div className="mb-2 flex items-center gap-2 rounded-lg p-1.5" style={{ backgroundColor: 'var(--bg-slate-100)', border: '1px solid var(--border-slate-200)' }}>
                    <img src={pendingImage.url} alt="Attached screenshot" className="h-10 w-10 rounded object-cover" />
                    <span className="min-w-0 flex-1 truncate text-xs text-soft">{pendingImage.name}</span>
                    <button
                      onClick={() => setPendingImage(null)}
                      className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full"
                      style={{ backgroundColor: 'var(--bg-white)', border: '1px solid var(--border-slate-200)' }}
                      aria-label="Remove attachment"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
                <div className="flex items-center gap-2">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={handlePickImage}
                  />
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    disabled={imageUploading || isAiThinking}
                    className="flex items-center justify-center w-9 h-9 rounded-lg transition-colors flex-shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                    style={{ backgroundColor: 'var(--bg-slate-100)', border: '1px solid var(--border-slate-200)', color: 'var(--text-slate-900)' }}
                    title="Attach a screenshot"
                    aria-label="Attach a screenshot"
                  >
                    {imageUploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <ImagePlus className="w-4 h-4" />}
                  </button>
                  <input
                    ref={inputRef}
                    type="text"
                    value={inputValue}
                    onChange={(e) => setInputValue(e.target.value)}
                    onKeyDown={handleKeyDown}
                    placeholder={pendingImage ? 'Ask about this screenshot...' : 'Ask me anything or attach a screenshot...'}
                    className="flex-1 px-3 py-2 rounded-lg text-sm focus:outline-none focus:ring-2 text-body" style={{ backgroundColor: 'var(--bg-slate-100)', border: '1px solid var(--border-slate-200)', '--tw-ring-color': 'var(--primary-color)' }}
                  />
                  <button
                    onClick={handleSend}
                    disabled={(!inputValue.trim() && !pendingImage) || isAiThinking || imageUploading}
                    className="flex items-center justify-center w-9 h-9 rounded-lg transition-colors flex-shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                    style={{ backgroundColor: 'var(--primary-color)', color: '#fff' }}
                  >
                    <Send className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

// ── Message Bubble Component ─────────────────────────────────────────

function MessageBubble({ message, onAction, onActionProposal }) {
  const isBot = message.role === 'bot';

  // Render **bold** markdown inline
  const renderText = (text) => {
    if (!text) return null;
    return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) => {
      if (part.startsWith('**') && part.endsWith('**')) {
        return <strong key={i}>{part.slice(2, -2)}</strong>;
      }
      return <span key={i}>{part}</span>;
    });
  };

  return (
    <div className={`flex ${isBot ? 'justify-start' : 'justify-end'}`}>
      <div className="max-w-[85%]">
        {message.imageUrl && (
          <img
            src={message.imageUrl}
            alt="Attached screenshot"
            className="mb-1.5 max-h-64 w-full rounded-xl object-contain"
            style={{ border: '1px solid var(--border-slate-200)' }}
          />
        )}
        <div
          className="px-3.5 py-2.5 text-sm whitespace-pre-wrap leading-relaxed"
          style={
            isBot
              ? {
                  borderRadius: '18px 18px 18px 4px',
                  backgroundColor: 'var(--bg-white)',
                  color: 'var(--text-slate-900)',
                  border: '1px solid var(--border-slate-200)',
                }
              : {
                  borderRadius: '18px 18px 4px 18px',
                  backgroundColor: 'var(--primary-color)',
                  color: '#fff',
                }
          }
        >
          {renderText(message.text)}
        </div>

        {/* Proposed write action — inert until the user taps Apply */}
        {isBot && message.actionProposal && (
          <div
            className="mt-2 rounded-xl p-3"
            style={{ backgroundColor: 'var(--bg-white)', border: '1px solid var(--border-slate-200)' }}
          >
            {message.actionProposal.resolved ? (
              <div className="text-xs" style={{ color: 'var(--text-slate-900)', opacity: 0.75 }}>
                {message.actionProposal.resolved === 'applied' && `Applied — ${message.actionProposal.label} is now ${message.actionProposal.after || '(blank)'}.`}
                {message.actionProposal.resolved === 'cancelled' && 'Cancelled — nothing was changed.'}
                {message.actionProposal.resolved === 'failed' && 'Could not apply — nothing was changed.'}
                {message.actionProposal.resolved === 'pending' && 'Applying…'}
              </div>
            ) : (
              <>
                <div className="text-xs font-semibold" style={{ color: 'var(--text-slate-900)' }}>
                  {message.actionProposal.label} on {message.actionProposal.target_label}
                </div>
                <div className="text-xs mt-1" style={{ color: 'var(--text-slate-900)', opacity: 0.8 }}>
                  {message.actionProposal.before
                    ? `"${message.actionProposal.before}" becomes "${message.actionProposal.after}"`
                    : `Set to "${message.actionProposal.after}"`}
                </div>
                <div className="flex gap-2 mt-2">
                  <button
                    onClick={() => onActionProposal?.(message, 'apply')}
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold text-white"
                    style={{ backgroundColor: 'var(--primary-color)' }}
                  >
                    Apply
                  </button>
                  <button
                    onClick={() => onActionProposal?.(message, 'cancel')}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium"
                    style={{ backgroundColor: 'var(--bg-white)', color: 'var(--text-slate-900)', border: '1px solid var(--border-slate-200)' }}
                  >
                    Cancel
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* Action buttons */}
        {isBot && message.actions && message.actions.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mt-2">
            {message.actions.map((action, idx) => (
              <button
                key={idx}
                onClick={() => onAction(action)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
                style={{
                  backgroundColor: action.badgeColor ? 'var(--bg-white)' : 'var(--primary-color)',
                  color: action.badgeColor ? 'var(--text-slate-900)' : '#fff',
                  border: action.badgeColor ? `1px solid ${action.badgeColor}` : 'none',
                  opacity: action.type === 'dismiss' ? 0.75 : 1,
                }}
                onMouseEnter={e => { e.currentTarget.style.opacity = '0.85'; }}
                onMouseLeave={e => { e.currentTarget.style.opacity = action.type === 'dismiss' ? '0.75' : '1'; }}
              >
                {action.label}
                {action.badgeText && (
                  <span
                    className="ml-0.5 px-1.5 py-0.5 rounded text-[10px] font-bold text-white"
                    style={{ backgroundColor: action.badgeColor || '#666' }}
                  >
                    {action.badgeText}
                  </span>
                )}
                {action.type === 'next' && <ChevronRight className="w-3 h-3" />}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}