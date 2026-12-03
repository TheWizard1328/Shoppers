import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';

/**
 * SQUARE BALANCE WATCH (owner request Dec 3 2026: "just keep an eye on the square
 * card, Loan & folder balances. Last few days I have gotten home and most of the
 * values were way off. Trued up 6 min ago").
 *
 * The Balances page numbers are only ever checked by the owner when he gets home,
 * which is hours after they first go wrong. This function is the memory the page
 * does not have: it takes one squareBalancesCompute result, stores a snapshot, and
 * returns the deltas against the previous snapshot plus plain-language flags.
 *
 * It deliberately does NOT recompute the balances. squareBalancesCompute is the one
 * source of truth for the card/loan figures (delivery credits, real withdrawals and
 * the deduction scope all live in it), so re-deriving them here would only create a
 * second opinion that can drift. This compares the app against ITSELF over time,
 * which is exactly what "the values were way off when I got home" means: a jump
 * nobody asked for.
 */

const WATCH_KEY = 'square_balance_watch';

// Workflow-called: the Square Balance Watch workflow lives in the Superagent app,
// and an invoke_backend_function step can only reach a function in its OWN app, so
// it arrives here through relayRxFunction with no user session (same pattern as
// rxHourlyDigest). A relay-key header is accepted in place of the admin session;
// direct calls from a device still need an admin.
const RELAY_KEY = Deno.env.get('RX_RELAY_KEY') || '6adf4c8bea92bae7fc06851d220e2f93a9d9902d';
const MAX_SNAPSHOTS = 240;

const cents = (v) => Math.round(Number(v || 0) * 100);
const dollars = (c) => Math.round(Number(c || 0)) / 100;

// squareBalancesCompute serialises its byLocId Map as [[locId, value], ...].
// Accept the object form too so this keeps working if that changes.
function normalizeByLocId(raw) {
  const out = new Map();
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return out; }
  }
  if (Array.isArray(raw)) {
    for (const pair of raw) {
      if (Array.isArray(pair) && pair[0]) out.set(String(pair[0]), pair[1] || {});
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) out.set(String(k), v || {});
  }
  return out;
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const relayKey = req.headers.get('x-rx-relay-key') || '';
    const viaRelay = !!relayKey && relayKey === RELAY_KEY;
    let user = null;
    try { user = await base44.auth.me(); } catch (_) { user = null; }
    if (!viaRelay) {
      if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
      if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const byLocId = normalizeByLocId(body?.byLocId);
    const computedAt = body?.computedAt || new Date().toISOString();

    // Config gives the true-up baseline and the folder side, which the compute
    // payload does not carry.
    let config = {};
    let configRecordId = null;
    try {
      const rows = await base44.asServiceRole.entities.AppSettings.filter({ setting_key: 'square_balances' });
      const rec = Array.isArray(rows) ? rows[0] : null;
      if (rec) {
        configRecordId = rec.id;
        const raw = rec.setting_value;
        config = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
      }
    } catch { /* baseline stays empty; card deltas still work */ }

    const baselineByLoc = new Map();
    for (const loc of (config?.locations || [])) {
      if (loc?.location_id) baselineByLoc.set(String(loc.location_id), loc);
    }

    const folderStart = dollars(cents(config?.folder_start));
    const current = [];
    const flags = [];
    for (const [locId, v] of byLocId) {
      const base = baselineByLoc.get(locId) || {};
      current.push({
        location_id: locId,
        name: v?.name || base.name || locId,
        card: dollars(cents(v?.cardEstimate)),
        loan: dollars(cents(v?.loanRemaining)),
        card_start: dollars(cents(base.card_start)),
        loan_start: dollars(cents(base.loan_start)),
        level: v?.level || null,
      });
      if (!Number.isFinite(Number(v?.cardEstimate))) {
        flags.push(`${v?.name || locId}: card balance is missing from the compute.`);
      } else if (cents(v.cardEstimate) < 0) {
        flags.push(`${v?.name || locId}'s Square card has gone negative.`);
      }
      if (!Number.isFinite(Number(v?.loanRemaining))) {
        flags.push(`${v?.name || locId}: loan balance is missing from the compute.`);
      }
    }

    // Previous snapshot
    let history = [];
    let watchRecordId = null;
    try {
      const rows = await base44.asServiceRole.entities.AppSettings.filter({ setting_key: WATCH_KEY });
      const rec = Array.isArray(rows) ? rows[0] : null;
      if (rec) {
        watchRecordId = rec.id;
        const raw = rec.setting_value;
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        history = Array.isArray(parsed?.snapshots) ? parsed.snapshots : [];
      }
    } catch { /* first run */ }

    const prev = history.length ? history[history.length - 1] : null;
    const prevByLoc = new Map((prev?.locations || []).map((l) => [String(l.location_id), l]));

    const deltas = [];
    for (const cur of current) {
      const before = prevByLoc.get(cur.location_id);
      if (!before) continue;
      const dCard = dollars(cents(cur.card) - cents(before.card));
      const dLoan = dollars(cents(cur.loan) - cents(before.loan));
      deltas.push({ location_id: cur.location_id, name: cur.name, dCard, dLoan });
      // A loan only ever goes DOWN as it is paid off. Going up means the true-up
      // baseline or the fee credits were rewritten under the owner.
      if (cents(dLoan) > 0) {
        flags.push(`${cur.name}'s loan went up ${dLoan.toFixed(2)} (was ${Number(before.loan).toFixed(2)}, now ${Number(cur.loan).toFixed(2)}).`);
      }
      // A card can move a long way on a real sale or sweep, but a silent jump of
      // more than a day's COD average in one watch step is what "way off" looked
      // like. Report it with both endpoints so the cause is obvious.
      if (Math.abs(cents(dCard)) >= 7500) {
        flags.push(`${cur.name}'s card jumped ${dCard >= 0 ? '+' : ''}${dCard.toFixed(2)} since the last check (${Number(before.card).toFixed(2)} to ${Number(cur.card).toFixed(2)}).`);
      }
    }

    // Folder baseline: the compute payload does not carry the folder balance, so
    // record the configured starting figure. A rewrite of it is exactly the kind of
    // silent move that makes the folder read wrong at the end of the day.
    if (prev && Number.isFinite(Number(prev.folder_start)) && cents(prev.folder_start) !== cents(folderStart)) {
      flags.push(`The folder starting figure changed from ${Number(prev.folder_start).toFixed(2)} to ${folderStart.toFixed(2)}.`);
    }
    // ── MESSAGE LAYOUT (owner request Dec 3 2026) ───────────────────────────
    // "When you send me these Square card updates can you format them a bit
    // better so that they're also easier to read when I look back on them by
    // putting each card on a separate line."
    // One problem sentence per line, then one two-line block per store (card on
    // its own line, loan on the next), so a past message scans top to bottom.
    const money = (v) => {
      const n = Number(v || 0);
      return `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`;
    };
    const moveText = (v) => {
      const n = Number(v || 0);
      if (Math.round(n * 100) === 0) return '';
      return `, ${n < 0 ? 'down' : 'up'} $${Math.abs(n).toFixed(2)} since the last check`;
    };
    const deltaByLoc = new Map(deltas.map((d) => [String(d.location_id), d]));
    const messageLines = [];
    for (const flag of flags) messageLines.push(flag);
    for (const loc of current) {
      const d = deltaByLoc.get(String(loc.location_id));
      const dCard = d ? Number(d.dCard) : null;
      const dLoan = d ? Number(d.dLoan) : null;
      const cardLine = (dCard !== null && Math.round(dCard * 100) === 0)
        ? `Unchanged @ ${money(loc.card)}`
        : `${money(loc.card)}${moveText(dCard)}`;
      messageLines.push(`${loc.name}: ${cardLine}`);
      messageLines.push(`Loan: ${money(loc.loan)}${moveText(dLoan)}`);
    }
    const message = messageLines.join('\n');

    const snapshot = { at: computedAt, folder_start: folderStart, locations: current, deltas };
    const nextHistory = [...history, snapshot].slice(-MAX_SNAPSHOTS);
    const payload = JSON.stringify({ snapshots: nextHistory, updated_at: new Date().toISOString() });
    try {
      if (watchRecordId) {
        await base44.asServiceRole.entities.AppSettings.update(watchRecordId, { setting_value: payload });
      } else {
        await base44.asServiceRole.entities.AppSettings.create({ setting_key: WATCH_KEY, setting_value: payload });
      }
    } catch (e) {
      console.log('[squareBalanceWatch] snapshot write failed:', e?.message || e);
    }

    return Response.json({
      success: true,
      checkedAt: computedAt,
      configRecordId,
      firstRun: !prev,
      folder_start: folderStart,
      locations: current,
      deltas,
      flags,
      message,
      flagCount: flags.length,
      snapshotCount: nextHistory.length,
    });
  } catch (error) {
    console.log('[squareBalanceWatch] error:', error?.message || error);
    return Response.json({ error: error?.message || 'Watch failed' }, { status: 500 });
  }
});
