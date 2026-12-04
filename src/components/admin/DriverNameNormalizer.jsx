import React, { useState } from 'react';
import { base44 } from '@/api/base44Client';
import { Button } from '@/components/ui/button';
import { Loader2, UserCheck } from 'lucide-react';

/**
 * DriverNameNormalizer — one-tap cleanup for Delivery.driver_name.
 *
 * OWNER RULE (Dec 4 2026): a delivery's driver_name must always be the
 * Data → AppUser user_name ("Robert", "Sandy"), never the platform Users name
 * ("Robert T", "Sandy W"). AppUser is the source of truth; the platform name is
 * only a fallback when no AppUser resolves for that driver_id.
 *
 * The work happens in the backfillDriverNames backend function, which is paged
 * and paced, so this loops until it reports has_more false. A dry run first
 * shows what would change without writing anything.
 */
export default function DriverNameNormalizer() {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  const run = async (dryRun) => {
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      let hasMore = true;
      let guard = 0;
      const totals = {
        processed: 0, updated: 0, alreadyCorrect: 0,
        resolvedFromAppUser: 0, resolvedFromPlatform: 0,
        resolvedFromInitialStrip: 0, unresolved: 0,
        samples: []
      };
      while (hasMore && guard < 40) {
        const res = await base44.functions.invoke('backfillDriverNames', { dryRun });
        const data = res?.data || res || {};
        totals.processed += data.processed || 0;
        totals.updated += data.updated || 0;
        totals.alreadyCorrect += data.alreadyCorrect || 0;
        totals.resolvedFromAppUser += data.resolved_from_app_user || data.resolvedFromAppUser || 0;
        totals.resolvedFromPlatform += data.resolved_from_platform || data.resolvedFromPlatform || 0;
        totals.resolvedFromInitialStrip += data.resolved_from_initial_strip || data.resolvedFromInitialStrip || 0;
        totals.unresolved += data.unresolved || 0;
        if (Array.isArray(data.samples) && totals.samples.length < 12) {
          totals.samples.push(...data.samples.slice(0, 12 - totals.samples.length));
        }
        hasMore = data.has_more === true || data.hasMore === true;
        guard += 1;
      }
      setResult({ dryRun, ...totals });
    } catch (e) {
      setError(e?.response?.data?.error || e?.message || 'Normalization failed');
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="rounded-xl border p-3 sm:p-4" style={{ borderColor: 'var(--border-slate-300)', background: 'var(--bg-white)' }}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-semibold" style={{ color: 'var(--text-slate-800)' }}>
            <UserCheck className="h-4 w-4" />
            Driver names on deliveries
          </div>
          <p className="mt-1 text-xs" style={{ color: 'var(--text-slate-500)' }}>
            Rewrites every Delivery.driver_name from AppUser.user_name (Robert, Sandy) and only falls back to the platform user name when no AppUser matches.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" disabled={running} onClick={() => run(true)}>
            Preview
          </Button>
          <Button size="sm" disabled={running} onClick={() => run(false)} className="bg-emerald-600 hover:bg-emerald-700 text-white">
            {running ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Normalize'}
          </Button>
        </div>
      </div>

      {error && (
        <p className="mt-2 text-xs text-red-600">{error}</p>
      )}

      {result && (
        <div className="mt-3 rounded-lg p-2 text-xs" style={{ background: 'var(--bg-slate-50)', color: 'var(--text-slate-700)' }}>
          <div className="font-semibold">
            {result.dryRun ? 'Preview only, nothing written' : 'Normalized'}: {result.updated} of {result.processed} rows
          </div>
          <div className="mt-1" style={{ color: 'var(--text-slate-500)' }}>
            {result.alreadyCorrect} already correct · {result.resolvedFromAppUser} from AppUser · {result.resolvedFromPlatform} from platform fallback · {result.resolvedFromInitialStrip} initial stripped · {result.unresolved} unresolved
          </div>
          {result.samples?.length > 0 && (
            <div className="mt-1" style={{ color: 'var(--text-slate-500)' }}>
              e.g. {result.samples.slice(0, 6).map((s) => `${s.from} → ${s.to}`).join(', ')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
