import React, { useCallback, useRef, useState } from 'react';
import { useRouteReplayState } from '@/components/simulator/useRouteReplayState';
import { seekReplayProgress } from '@/components/simulator/replayStore';
import { progressAt, replayClock } from '@/components/simulator/routeReplayTrack';

/**
 * OWNER SPEC (Dec 25 2026): "a timeline bar spanning the right side of the
 * screen just like the Temperature bar does on the left. Sliding or clicking this
 * bar will show the selected drivers location at that time of the day along his
 * route."
 *
 * Time runs top -> bottom: the first breadcrumb of the day is at the top, the last
 * at the bottom. The stop ticks are the day's real completion times, so the owner
 * can see where the driver was between stops as well as at them. Dragging scrubs;
 * it never pauses a running replay, so sliding while it plays keeps playing from
 * the new point.
 */
export default function ReplayTimelineBar({ topInset = 84, bottomInset = 120 }) {
  const replay = useRouteReplayState();
  const trackRef = useRef(null);
  const draggingRef = useRef(false);
  const [dragging, setDragging] = useState(false);

  const seekFromEvent = useCallback((clientY) => {
    const el = trackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (!rect.height) return;
    const p = (clientY - rect.top) / rect.height;
    seekReplayProgress(p);
  }, []);

  if (!replay.active || !replay.track) return null;

  const progress = progressAt(replay.track, replay.cursorMs);
  const pct = `${Math.round(progress * 1000) / 10}%`;
  const clock = replayClock(replay.cursorMs);

  return (
    <div
      className="z-[120] select-none"
      style={{ position: 'absolute', right: '4px', top: `${topInset}px`, bottom: `${bottomInset}px`, width: '48px', pointerEvents: 'auto' }}
      data-immersive-keep="true"
    >
      <div className="relative h-full w-full">
        {/* OWNER REQUEST (Dec 26 2026): "the timeline bar should also show thicker bars for
            each stop based on the arrival and actual completion times for each stop. So stop 1
            should have a 39 min thickness bar too." One band per stop, drawn wider than the
            rail so it reads as a bar, its height is the time spent at that stop (arrival ->
            completion). Drawn BEFORE the rail so the rail and its elapsed fill stay on top. */}
        {(replay.track.stops || []).map((s) => {
          const startMs = Number.isFinite(s.arrivalMs) ? s.arrivalMs : s.ms;
          const p0 = progressAt(replay.track, startMs);
          const p1 = progressAt(replay.track, s.ms);
          const heightPct = Math.max(0.8, (p1 - p0) * 100);
          const mins = Math.max(0, Math.round((s.ms - startMs) / 60000));
          return (
            <div
              key={`band-${s.id}`}
              title={`${s.isPickup ? 'Pickup' : `Stop ${s.order ?? ''}`} · ${s.label || ''} · ${mins} min`}
              className="absolute left-1/2 -translate-x-1/2 w-[26px] rounded-full border border-emerald-200/70 bg-emerald-500/80 pointer-events-none"
              style={{ top: `${Math.round(p0 * 1000) / 10}%`, height: `${heightPct}%` }}
            />
          );
        })}

        {/* the rail */}
        <div
          ref={trackRef}
          role="slider"
          tabIndex={0}
          aria-label="Route replay timeline"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress * 100)}
          onPointerDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            draggingRef.current = true;
            setDragging(true);
            try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* not fatal */ }
            seekFromEvent(e.clientY);
          }}
          onPointerMove={(e) => {
            if (!draggingRef.current) return;
            e.preventDefault();
            seekFromEvent(e.clientY);
          }}
          onPointerUp={(e) => {
            draggingRef.current = false;
            setDragging(false);
            try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* not fatal */ }
          }}
          onPointerCancel={() => { draggingRef.current = false; setDragging(false); }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp') { e.preventDefault(); seekReplayProgress(progress - 0.02); }
            if (e.key === 'ArrowDown') { e.preventDefault(); seekReplayProgress(progress + 0.02); }
          }}
          className="absolute top-0 bottom-0 left-1/2 -translate-x-1/2 w-[16px] rounded-full bg-slate-900/70 border border-white/40 shadow-lg cursor-pointer touch-none"
          style={{ WebkitTapHighlightColor: 'transparent' }}
        >
          {/* the elapsed part of the day */}
          <div
            className="absolute left-0 right-0 top-0 rounded-full bg-gradient-to-b from-sky-400 to-sky-600"
            style={{ height: pct }}
          />
          {/* one dash per completed stop */}
          {(replay.track.stops || []).map((s) => {
            const sp = progressAt(replay.track, s.ms);
            return (
              <span
                key={s.id}
                className="absolute left-0 right-0 h-[2px] bg-white/70"
                style={{ top: `${Math.round(sp * 1000) / 10}%` }}
              />
            );
          })}
        </div>

        {/* the thumb, with the clock for that moment */}
        <div
          className="absolute left-1/2 -translate-x-1/2 pointer-events-none"
          style={{ top: pct }}
        >
          <div className={`h-3.5 w-3.5 -translate-y-1/2 rounded-full bg-white shadow-md ring-2 ring-sky-500 ${dragging ? 'scale-125' : ''} transition-transform`} />
          <div className="absolute right-[22px] -translate-y-[calc(50%+2px)] whitespace-nowrap rounded-md bg-slate-900/85 px-1.5 py-0.5 text-[10px] font-bold text-white shadow">
            {clock}
          </div>
        </div>

        {/* day bounds */}
        <div className="absolute -top-4 left-1/2 -translate-x-1/2 whitespace-nowrap rounded bg-slate-900/70 px-1 py-[1px] text-[9px] font-bold tracking-wide text-white/90">
          REPLAY
        </div>
        <div className="absolute -bottom-4 left-1/2 -translate-x-1/2 whitespace-nowrap text-[9px] font-semibold text-slate-700 dark:text-slate-200">
          {replayClock(replay.track.endMs)}
        </div>
      </div>
    </div>
  );
}
