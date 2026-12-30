import React from "react";
import { useDevice } from "@/components/utils/DeviceContext";
import { X, ArrowRight, TrendingUp, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isAppDarkTheme } from "@/lib/utils";

/**
 * Shows a before/after comparison of route optimization for AppOwner.
 * Sorted by new stop order (after optimization).
 *
 * Props:
 *   open: boolean
 *   onClose: () => void
 *   rows: Array<{
 *     deliveryId: string,
 *     name: string,           // patient/store/cycling marker display name
 *     oldStopOrder: number,
 *     oldEta: string,         // "HH:mm" or null
 *     newStopOrder: number,
 *     newEta: string,         // "HH:mm" or null
 *     orderChanged: boolean,
 *   }>
 */
export default function RouteOptimizationCompareDialog({ open, onClose, rows = [], orderBase = 1 }) {
  const { isMobile } = useDevice();

  // Dark mode here — the app's real dark-mode system flips the --bg-white /
  // --text-slate-XXX / --border-slate-200 custom properties on html.dark-theme
  // (or html.auto-theme under prefers-color-scheme). This dialog previously
  // used Tailwind's ambient `dark:` class variants for the same job, but those
  // weren't reliably activating here (header/rows/footer all stayed light),
  // hiding the whole panel's readability at night. Switching structural colors
  // (backgrounds, borders, base text) to the same CSS-variable tokens used
  // everywhere else in the app guarantees they track the real theme state.
  // Amber/emerald/blue accent highlights are kept but resolved from this same
  // isDark flag instead of dark: classes, for the same reason.
  // isAppDarkTheme() reads the app's OWN theme classes (light-theme /
  // dark-theme / auto-theme + dark), never the OS setting.
  const [isDark, setIsDark] = React.useState(() => isAppDarkTheme());

  React.useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const root = document.documentElement;
    const sync = () => setIsDark(isAppDarkTheme());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, [open]);

  if (!open) return null;

  // If newStopOrder is still null on all rows, we're in "before" (loading) state
  const isLoading = rows.length > 0 && rows.every(r => r.newStopOrder === null);
  // Sort by new order when available, otherwise by old order
  // OWNER RULE (Nov 24 2026): this panel lists the OPTIMIZED route, pending stops
  // included, so the order is the ETA order — not the map/stop_order order, which
  // deliberately keeps pending stops off the road. Sorting by new ETA (stop_order
  // as the tie-break) is what puts a pending stop where its ETA actually falls.
  const _etaMinutes = (v) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(v || ''));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  // OWNER REPORT (Dec 3 2026): "when new pending stops have been freshly added and
  // have not yet been optimized to get ETAs they keep getting listed first". A row
  // with no ETA fell through to `(newStopOrder || 0)` — a null order reads as 0, so
  // every un-optimized stop floated to the top. A stop with no ETA now takes its
  // RECORDED delivery start time as its temporary place in the timeline (ETA and
  // start are both minutes of day, so the two compare coherently), and only a stop
  // with neither goes last. Never first.
  const _startMinutes = (v) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(v || ''));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const _orderKey = (r) => {
    const n = Number(r?.newStopOrder);
    return Number.isFinite(n) && n > 0 ? n : Infinity;
  };
  const _timeKey = (r) => {
    const eta = _etaMinutes(r.newEta);
    if (eta != null) return eta;
    const st = _startMinutes(r.startTime) ?? _startMinutes(r.oldStartTime);
    return st != null ? st : Infinity;
  };
  const sorted = [...rows].sort((a, b) => {
    if (isLoading) {
      // OWNER RULE (Dec 4 2026, second pass): "those pending stops if they've got
      // no etas yet or stop order numbers possibly they should be at the bottom of
      // the list before the optimizer finishes if they've already got etas or stop
      // numbers they should be sorted on that list based on those etas and stop
      // order numbers not placing them at the top out of sequence from a previous
      // optimization."
      // While the optimizer runs, the panel is the route AS IT STANDS:
      //   1. a row that already has a pre-generated ETA or a stored stop_order is
      //      placed on that timeline — ETA first (the real arrival), stored
      //      stop_order as the tie-break;
      //   2. a row with NEITHER goes to the BOTTOM of the list, never the top;
      //   3. the recorded START is only a last tie-break inside a group, because a
      //      start is a gate ("usable any time after"), never a position. Every
      //      pending Londonderry stop carries the pickup's own 16:05 start, which
      //      is what used to launch the whole block to the top.
      const ea = _etaMinutes(a.oldEta);
      const eb = _etaMinutes(b.oldEta);
      const oa = Number(a.oldStopOrder);
      const ob = Number(b.oldStopOrder);
      const hasA = Number.isFinite(oa) && oa > 0;
      const hasB = Number.isFinite(ob) && ob > 0;
      const seqA = ea != null || hasA;
      const seqB = eb != null || hasB;
      if (seqA !== seqB) return seqA ? -1 : 1; // un-sequenced rows sink to the bottom
      if (seqA) {
        const ka = ea != null ? ea : Infinity;
        const kb = eb != null ? eb : Infinity;
        if (ka !== kb) return ka - kb;
        if (hasA && hasB && oa !== ob) return oa - ob;
        if (hasA !== hasB) return hasA ? -1 : 1;
      }
      const ta = _startMinutes(a.startTime) ?? Infinity;
      const tb = _startMinutes(b.startTime) ?? Infinity;
      if (ta !== tb) return ta - tb;
      return String(a.name || '').localeCompare(String(b.name || ''));
    }
    // The finished panel is the route AS APPLIED, so the written stop_order leads
    // and the ETA only breaks a tie. Sorting by ETA first is what let a stale ETA
    // from an old slot display a stop in the wrong place (owner report Dec 30 2026).
    const oa = _orderKey(a);
    const ob = _orderKey(b);
    if (oa !== ob) return oa - ob;
    const ka = _timeKey(a);
    const kb = _timeKey(b);
    if (ka !== kb) return ka - kb;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });

  // OWNER RULE (Nov 25 2026): the new "#" column must reflect the ACTUAL new stop
  // order numbers, not a list starting at 1. "Start from the same stop order
  // number as the first item in the list so in this case the first stop order for
  // the new stop should be 30 as well." The list is sorted by new ETA, so the base
  // is the stored stop_order of the row that now leads the route; every following
  // row counts up from it. Falls back to the caller's base when the leading row
  // has no stored number yet.
  // Nov 27 2026 (re-applied after a revert): base is the LOWEST stored order in
  // the list, so a stop that moved to the front never drags the numbering up.
  const _baseOrder = (() => {
    const olds = rows.map((r) => Number(r?.oldStopOrder)).filter((n) => Number.isFinite(n) && n > 0);
    if (olds.length) return Math.min(...olds);
    return orderBase;
  })();

  // OWNER RULES: this Before vs After panel must sit ABOVE the three FABs (torch,
  // map cycle, manual optimize — all at 10080) AND above the stop card container,
  // which moved to 10090 on Dec 3 2026 so an expanded card blocks the FABs on
  // narrow screens. The panel is now 10110 with its backdrop at 10100. Still well
  // below the mobile header/nav (51000) and the floating notices (62000).
  // Mobile: center in the space between the top header (~56px) and bottom nav (~64px)
  // so the dialog sits visually centred in the usable viewport area
  const positionStyle = isMobile
    ? {
        position: "fixed",
        top: "calc(56px + (100dvh - 56px - 64px) / 2)",
        left: "50%",
        transform: "translate(-50%, -50%)",
        width: "calc(100vw - 24px)",
        maxWidth: 480,
        zIndex: 10110,
      }
    : {
        position: "fixed",
        top: "50%",
        left: 272,
        transform: "translateY(-50%)",
        width: "auto",
        minWidth: 360,
        maxWidth: 520,
        zIndex: 10110,
      };

  // Accent colors — hand-picked light/dark pairs (amber/emerald/blue/green/red)
  // matching the original Tailwind intent, resolved via isDark instead of dark:.
  const accent = {
    emeraldIcon: isDark ? '#34d399' : '#10b981',
    blueChipBg: isDark ? 'rgba(30, 58, 138, 0.6)' : '#dbeafe',
    blueChipText: isDark ? '#93c5fd' : '#1d4ed8',
    closeIcon: isDark ? '#94a3b8' : '#64748b',
    closeIconHover: isDark ? '#f1f5f9' : '#0f172a',
    amberMovedBg: isDark ? 'rgba(120, 53, 15, 0.4)' : '#fffbeb',
    amberMovedBorder: isDark ? 'rgba(146, 64, 14, 0.4)' : '#fef3c7',
    amberArrow: isDark ? '#fbbf24' : '#f59e0b',
    amberText: isDark ? '#fcd34d' : '#92400e',
    greenText: isDark ? '#4ade80' : '#15803d',
    redText: isDark ? '#f87171' : '#b91c1c',
    emeraldText: isDark ? '#34d399' : '#047857',
    dimText: isDark ? '#64748b' : '#cbd5e1',
    amberSwatchBg: isDark ? 'rgba(120, 53, 15, 0.6)' : '#fef3c7',
    amberSwatchBorder: isDark ? '#b45309' : '#fde68a',
  };

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/40 z-[10100]"
        onClick={onClose}
      />

      {/* Dialog */}
      <div
        style={{ ...positionStyle, background: 'var(--bg-white)', borderColor: 'var(--border-slate-200)' }}
        className="rounded-2xl shadow-2xl border flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 rounded-t-2xl border-b" style={{ background: 'var(--bg-slate-50)', borderColor: 'var(--border-slate-200)' }}>
          <div className="flex items-center gap-2">
            {isLoading
              ? <Loader2 className="w-4 h-4 text-amber-500 animate-spin" />
              : <TrendingUp className="w-4 h-4" style={{ color: accent.emeraldIcon }} />
            }
            <span className="font-semibold text-sm" style={{ color: 'var(--text-slate-900)' }}>
              {isLoading ? "Optimizing Route…" : "Route Optimization — Before vs After"}
            </span>
            <span className="text-xs px-2 py-0.5 rounded-full" style={{ background: accent.blueChipBg, color: accent.blueChipText }}>
              {sorted.length} stops
            </span>
          </div>
          <Button aria-label="Close comparison" variant="ghost" size="icon" className="h-7 w-7" style={{ color: accent.closeIcon }} onClick={onClose}>
            <X className="w-4 h-4" />
          </Button>
        </div>

        {/* Column headers: Old # | Old ETA | Stop | New ETA | New # */}
        <div className="grid grid-cols-[32px_52px_minmax(0,1fr)_60px_32px] gap-x-1 px-3 py-2 border-b text-xs font-semibold" style={{ background: 'var(--bg-slate-100)', borderColor: 'var(--border-slate-200)', color: 'var(--text-slate-500)' }}>
          <div className="text-center">#</div>
          <div className="text-center">Old ETA</div>
          <div className="text-center">Stop</div>
          <div className="text-center">New ETA</div>
          <div className="text-center">#</div>
        </div>

        {/* Rows */}
        <div className="overflow-y-auto" style={{ background: 'var(--bg-white)', maxHeight: isMobile ? "55vh" : "60vh" }}>
          {sorted.length === 0 ? (
            <div className="text-center text-sm py-10" style={{ color: 'var(--text-slate-400)' }}>No stops to compare</div>
          ) : (
            sorted.map((row, idx) => {
              // OWNER RULE (Nov 24 2026): a pending stop keeps its stored stop_order until
              // it is actually transitioned, so the "#" here is the SIMULATED position in
              // this optimized list (its ETA position), not the stored number.
              const pending = row.newStopOrder === null;
              // OWNER REPORT (Dec 30 2026): "I am seeing a new order being generated on
              // the before and after panel but the dashboard is not updating to that
              // order ... Velma Geddes keeps showing #43 but the before & after panel
              // places it at #42. Nothing changes after every attempt."
              //
              // The panel printed _baseOrder + idx: a POSITION in an ETA-sorted copy of
              // the list, not the number that was written. When the shared rules moved a
              // stop (Jean Bugnet 18:00 start lifted from #48 to #42) his ETA stayed
              // 20:15 from his old slot, so the ETA sort put him last, the panel numbered
              // him #48, and the dashboard correctly kept him at #42. The panel was
              // promising a reorder the commit never wrote. The "#" column now prints the
              // stop_order the engine actually wrote; only a row with no number yet (a
              // pending stop, still "…") falls back to the running position.
              const simulatedOrder = isLoading ? null : (row.newStopOrder ?? (_baseOrder + idx));
              const moved = !isLoading && row.oldStopOrder !== simulatedOrder;
              return (
                <div
                  key={row.deliveryId || idx}
                  className="grid grid-cols-[32px_52px_minmax(0,1fr)_60px_32px] gap-x-1 px-3 py-2 items-center border-b text-xs"
                  style={{
                    background: moved ? accent.amberMovedBg : 'var(--bg-white)',
                    borderColor: moved ? accent.amberMovedBorder : 'var(--border-slate-200)',
                  }}
                >
                  {/* Old stop order */}
                  <div className="text-center font-mono" style={{ color: 'var(--text-slate-400)' }}>
                    {row.oldStopOrder ?? "—"}
                  </div>

                  {/* Old ETA */}
                  <div className="text-center font-mono" style={{ color: 'var(--text-slate-500)' }}>
                    {row.oldEta || "—"}
                  </div>

                  {/* Store badge + Stop name */}
                  <div className="flex items-center gap-1.5 min-w-0">
                    {moved && (
                      <ArrowRight className="w-3 h-3 flex-shrink-0" style={{ color: accent.amberArrow }} />
                    )}
                    {row.isCyclingStart && (
                      <span className="flex-shrink-0 w-2.5 h-2.5 rounded-full bg-green-500" title="Cycling Start" />
                    )}
                    {row.isCyclingEnd && (
                      <span className="flex-shrink-0 w-2.5 h-2.5 rounded-full bg-red-500" title="Cycling End" />
                    )}
                    {!row.isCyclingStart && !row.isCyclingEnd && row.storeAbbrev && (
                      <span
                        className="text-[9px] font-bold leading-none px-1.5 py-0.5 rounded-full text-white flex-shrink-0"
                        style={{ backgroundColor: row.storeColor || '#64748b' }}
                      >
                        {row.storeAbbrev}
                      </span>
                    )}
                    <span
                      className="truncate font-medium"
                      style={{
                        color: row.isCyclingStart
                          ? accent.greenText
                          : row.isCyclingEnd
                          ? accent.redText
                          : moved
                          ? accent.amberText
                          : 'var(--text-slate-700)'
                      }}
                      title={row.name}
                    >
                      {row.name || "Unknown"}
                    </span>
                  </div>

                  {/* New ETA */}
                  <div className="text-center font-mono font-semibold" style={{ color: accent.emeraldText }}>
                    {pending ? <span style={{ color: accent.dimText }}>…</span> : (row.newEta || "—")}
                  </div>

                  {/* New stop order */}
                  <div className="text-center font-mono font-bold" style={{ color: accent.emeraldText }}>
                    {isLoading ? <span style={{ color: accent.dimText }}>…</span> : (row.newStopOrder ?? (_baseOrder + idx))}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Footer legend */}
        <div className="px-4 py-2 rounded-b-2xl border-t flex items-center gap-4 text-xs" style={{ background: 'var(--bg-slate-50)', borderColor: 'var(--border-slate-200)', color: 'var(--text-slate-500)' }}>
          <span className="flex items-center gap-1">
            <span className="w-3 h-3 rounded border inline-block" style={{ background: accent.amberSwatchBg, borderColor: accent.amberSwatchBorder }} />
            Stop position changed
          </span>
          <span className="flex items-center gap-1">
            <span className="font-bold" style={{ color: accent.emeraldText }}>#</span>
            = new order
          </span>
        </div>
      </div>
    </>
  );
}