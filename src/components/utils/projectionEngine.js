/**
 * projectionEngine.js — which projection manager is live.
 *
 * OWNER REQUEST (Dec 22 2026): the Refresh Projections button on the Add to Route
 * form carries a press-and-hold that flips between the in-app hard-coded manager
 * and the AI model, exactly like the re-optimize FAB's hold does for routing.
 *
 * Storage mirrors the routing engine: one AppSettings row ('patient_projections')
 * holding `projectionEngine: 'heuristic' | 'ai'`, plus a device cache so the badge
 * and the list survive an offline boot. The OWNER-ONLY GATE LIVES HERE, in the
 * resolver: a row that says 'ai' resolves to 'ai' only for the App Owner, so the
 * untested path can never reach a dispatcher or a driver even if the setting is
 * published. Cycling and writing are owner-gated too.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { base44 } from '@/api/base44Client';
import { isAppOwner } from './userRoles';
import { getAppSettingRows, refreshAppSetting } from './appSettingsCache';

export const PROJECTION_ENGINES = ['heuristic', 'ai'];
export const PROJECTION_SETTINGS_KEY = 'patient_projections';
export const AI_PROJECTION_MODEL_KEY = 'ai_projection_model';
const CACHE_KEY = 'rxdeliver_patient_projections_settings';
const MODE_TTL_MS = 60000;

export const resolveProjectionEngine = (value, user) => {
  const raw = String(value?.projectionEngine || '').toLowerCase();
  if (raw === 'ai') return isAppOwner(user) ? 'ai' : 'heuristic';
  return 'heuristic';
};

/** Badge for the Refresh Projections button: H for the hard-coded manager,
 *  A for the AI model, same corner-badge language as the routing FABs. */
export const getProjectionEngineBadge = (engine) => (
  engine === 'ai'
    ? { letter: 'A', label: 'AI model (owner test)', tone: 'violet', className: 'bg-violet-600 text-white' }
    : { letter: 'H', label: 'Hard-coded manager', tone: 'slate', className: 'bg-slate-600 text-white' }
);

const readCachedEngine = () => {
  try {
    const raw = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    return raw?.projectionEngine || null;
  } catch (_) { return null; }
};

const writeCachedEngine = (engine) => {
  try {
    const raw = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}') || {};
    raw.projectionEngine = engine;
    localStorage.setItem(CACHE_KEY, JSON.stringify(raw));
  } catch (_) {}
};

const pickRow = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  // A stray duplicate row must never win: the most recently updated row is the one
  // the owner last wrote (same rule the route settings row follows).
  return rows.slice().sort((a, b) => {
    const ta = Date.parse(a?.updated_date || a?.created_date || 0) || 0;
    const tb = Date.parse(b?.updated_date || b?.created_date || 0) || 0;
    return tb - ta;
  })[0];
};

let _modeCache = { engine: null, at: 0 };

/** The engine this user may actually run. Owner-gated inside the resolver. */
export async function getActiveProjectionEngine(currentUser) {
  if (_modeCache.engine && Date.now() - _modeCache.at < MODE_TTL_MS) return _modeCache.engine;
  const cached = readCachedEngine();
  try {
    const rows = await getAppSettingRows(PROJECTION_SETTINGS_KEY);
    const value = pickRow(rows)?.setting_value || {};
    const engine = resolveProjectionEngine(value, currentUser);
    _modeCache = { engine, at: Date.now() };
    return engine;
  } catch (_) {
    // Offline: fall back to the device cache, still through the owner gate.
    const engine = resolveProjectionEngine({ projectionEngine: cached }, currentUser);
    _modeCache = { engine, at: Date.now() };
    return engine;
  }
}

export const invalidateProjectionEngineCache = () => { _modeCache = { engine: null, at: 0 }; };

/** The fitted model (statistics only — the decisions live in aiProjectionModel). */
export async function loadAiProjectionModel() {
  try {
    const rows = await getAppSettingRows(AI_PROJECTION_MODEL_KEY);
    const value = pickRow(rows)?.setting_value || null;
    if (value && value.patients) return value;
    return null;
  } catch (_) { return null; }
}

/** Write one engine. Owner only. Fitting the model is fired here, owner-only and
 *  fire-and-forget, so the switch never waits on the fit. */
export async function setActiveProjectionEngine(engine, currentUser) {
  if (!currentUser || !isAppOwner(currentUser)) return null;
  const next = PROJECTION_ENGINES.includes(String(engine || '').toLowerCase())
    ? String(engine).toLowerCase()
    : 'heuristic';
  try {
    const rows = await refreshAppSetting(PROJECTION_SETTINGS_KEY);
    const row = pickRow(rows);
    const value = { ...(row?.setting_value || {}) };
    value.projectionEngine = next;
    value.updated_by = currentUser?.email || null;
    value.updated_at = new Date().toISOString();
    if (row?.id) {
      await base44.entities.AppSettings.update(row.id, { setting_value: value });
    } else {
      await base44.entities.AppSettings.create({
        setting_key: PROJECTION_SETTINGS_KEY,
        setting_value: value,
        description: 'Patient projection engine (heuristic | ai)',
      });
    }
    writeCachedEngine(next);
    invalidateProjectionEngineCache();
    await refreshAppSetting(PROJECTION_SETTINGS_KEY).catch(() => null);

    if (next === 'ai') {
      Promise.resolve()
        .then(async () => {
          const res = await base44.functions.invoke('rxProjectionLearner', { days: 365 });
          const model = res?.data?.model;
          if (model?.patients) {
            console.log(`[AiProjections] model fitted: ${Object.keys(model.patients).length} patients from ${model.samples?.deliveries || 0} deliveries over ${model.days} days`);
          } else {
            console.warn('[AiProjections] model fit returned nothing:', res?.data?.reason || res?.data?.error || 'unknown');
          }
        })
        .catch((err) => console.warn('[AiProjections] model fit failed (AI engine still on):', err?.message || err));
    }

    try { window.dispatchEvent(new CustomEvent('projectionEngineChanged', { detail: { engine: next } })); } catch (_) {}
    return next;
  } catch (err) {
    console.error('[projectionEngine] setActiveProjectionEngine failed:', err?.message || err);
    return null;
  }
}

/** Press-and-hold cycle: heuristic -> ai -> heuristic. Owner only. Reads fresh so
 *  a stale cache can never make the cycle skip a state. */
export async function cycleActiveProjectionEngine(currentUser) {
  if (!currentUser || !isAppOwner(currentUser)) return null;
  let current = 'heuristic';
  try {
    const rows = await refreshAppSetting(PROJECTION_SETTINGS_KEY);
    current = resolveProjectionEngine(pickRow(rows)?.setting_value || {}, currentUser);
  } catch (_) {
    current = readCachedEngine() === 'ai' ? 'ai' : 'heuristic';
  }
  const idx = PROJECTION_ENGINES.indexOf(current);
  const next = PROJECTION_ENGINES[(idx + 1) % PROJECTION_ENGINES.length];
  return setActiveProjectionEngine(next, currentUser);
}

/**
 * Shared engine state for the two places that care: the projection list itself
 * (useDeliveryProjectionManager) and the Refresh Projections button that carries
 * the press-and-hold. Both instances listen to the same event, so a hold in the
 * panel re-badges the button AND rebuilds the list from the other engine.
 */
export function useProjectionEngine(currentUser) {
  const [state, setState] = useState({ engine: 'heuristic', model: null, ready: false });

  const reload = useCallback(async () => {
    const [engine, model] = await Promise.all([
      getActiveProjectionEngine(currentUser).catch(() => 'heuristic'),
      loadAiProjectionModel().catch(() => null),
    ]);
    setState({ engine, model, ready: true });
    return engine;
  }, [currentUser]);

  useEffect(() => {
    let alive = true;
    reload().catch(() => {});
    const onChange = () => { if (alive) reload().catch(() => {}); };
    try { window.addEventListener('projectionEngineChanged', onChange); } catch (_) {}
    return () => {
      alive = false;
      try { window.removeEventListener('projectionEngineChanged', onChange); } catch (_) {}
    };
  }, [reload]);

  const cycle = useCallback(async () => {
    const next = await cycleActiveProjectionEngine(currentUser);
    // DIAGNOSTIC (owner report Dec 22 2026: the hold only highlighted the text).
    // One row per hold attempt, so the next report says plainly whether the
    // gesture fired at all and whether the write landed. Owner presses only.
    try {
      base44.entities.RemoteLogEntry.create({
        level: next ? 'info' : 'error',
        message: `[Projections] hold fired -> ${next || 'switch failed'}`,
        timestamp: new Date().toISOString(),
        user_id: currentUser?.id || null,
        user_name: currentUser?.full_name || currentUser?.email || null,
        metadata: { source: 'projection_hold', engine: next || null },
      }).catch(() => {});
    } catch (_) { /* diagnostics never break the switch */ }
    if (next) await reload().catch(() => {});
    return next;
  }, [currentUser, reload]);

  return {
    engine: state.engine,
    model: state.model,
    ready: state.ready,
    isOwner: isAppOwner(currentUser),
    badge: getProjectionEngineBadge(state.engine),
    cycle,
    reload,
  };
}

// Press-and-hold on Refresh Projections. 650ms is deliberately shorter than the
// re-optimize FAB's 2s: this button is small and lives in a panel the user is
// already tapping, and a tap must still refresh normally.
export const PROJECTION_HOLD_MS = 650;
export const PROJECTION_HOLD_LABEL = '0.7s';

/**
 * Returns the timer plumbing for the hold. `firedRef` is read by the click
 * handler so releasing a completed hold never also runs the plain refresh.
 */
export function useProjectionEngineHold({ isOwner, cycle }) {
  const timerRef = useRef(null);
  const firedRef = useRef(false);

  const cancel = useCallback(() => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
  }, []);

  const start = useCallback(() => {
    if (!isOwner || typeof cycle !== 'function') return;
    firedRef.current = false;
    cancel();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      firedRef.current = true;
      Promise.resolve(cycle()).catch(() => {});
    }, PROJECTION_HOLD_MS);
  }, [isOwner, cycle, cancel]);

  useEffect(() => cancel, [cancel]);

  return { firedRef, start, end: cancel };
}

/**
 * Gesture props for the Refresh Projections button.
 *
 * WHY TOUCH EVENTS AS WELL AS POINTER EVENTS (owner report Dec 22 2026: "every
 * time I try to tap and hold the button to switch the engine all it does is
 * highlights the text on the button"). On Android a long press starts the
 * browser's own selection / long-click gesture, which fires pointercancel and
 * killed the 650ms timer before it could reach the switch. The timer is now
 * driven by touchstart/touchend as well (pointer events still serve the mouse),
 * a small finger drift cancels it so the panel still scrolls, and the style
 * below stops the selection and the tap-highlight flash that looked like a
 * highlight. Releasing a completed hold still must not also run the tap.
 */
export function useProjectionHoldGesture({ start, end }) {
  const touchRef = useRef(null);   // {x,y} while a finger is down, null for mouse
  return useMemo(() => ({
    onPointerDown: (e) => { if (e.pointerType === 'touch') return; start(); },
    onPointerUp: () => { if (!touchRef.current) end(); },
    onPointerLeave: () => { if (!touchRef.current) end(); },
    onPointerCancel: () => { if (!touchRef.current) end(); },
    onTouchStart: (e) => {
      const t = e.touches && e.touches[0];
      touchRef.current = t ? { x: t.clientX, y: t.clientY } : { x: 0, y: 0 };
      start();
    },
    onTouchMove: (e) => {
      const o = touchRef.current; const t = e.touches && e.touches[0];
      if (!o || !t) return;
      if (Math.hypot(t.clientX - o.x, t.clientY - o.y) > 12) end();   // a scroll, not a hold
    },
    onTouchEnd: () => { touchRef.current = null; end(); },
    onTouchCancel: () => { touchRef.current = null; end(); },
    onContextMenu: (e) => e.preventDefault(),
    onSelectStart: (e) => e.preventDefault(),
    onDragStart: (e) => e.preventDefault(),
    draggable: false,
  }), [start, end]);
}

/** Inline styles that stop the browser hijacking the press (kept out of the
 *  Tailwind class list so they cannot be lost in a className merge). */
export const PROJECTION_HOLD_STYLE = {
  userSelect: 'none',
  WebkitUserSelect: 'none',
  WebkitTouchCallout: 'none',
  WebkitTapHighlightColor: 'transparent',
  touchAction: 'manipulation',
};
