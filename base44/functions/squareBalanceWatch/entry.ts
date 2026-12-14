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
// OWNER REPORT (Dec 14 2026): "[AppSettings] was oversize and got slimmed for
// transport" on four devices, eleven times, for square_balance_watch. The only
// snapshot this function ever reads is the LAST one (prev, for the negative-card
// and folder checks), yet the record kept 240 of them: 61 snapshots at ~730 bytes
// made setting_value 44 KB, and any field over 10 KB is emptied by the realtime
// broadcaster, so every device received a stub of the settings row. Six snapshots
// (the last three hours at the 30 minute cadence) keep the record around 4 KB,
// well under the 10 KB slim threshold, while still leaving the last few checks for
// debugging.
const MAX_SNAPSHOTS = 6;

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
    // The folder total is not part of byLocId: it is the config's folder_start
    // plus every delivery credit's folder slice plus the owner's own folder
    // moves since the true-up (same rule the Balances page uses). The workflow
    // forwards deliveryCredits and config so this can be computed here.
    const bodyDeliveryCredits = Array.isArray(body?.deliveryCredits) ? body.deliveryCredits : null;
    const bodyConfig = body?.config && typeof body.config === 'object' ? body.config : null;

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

    if (!config || !Object.keys(config).length) config = bodyConfig || {};
    const baselineByLoc = new Map();
    for (const loc of (config?.locations || [])) {
      if (loc?.location_id) baselineByLoc.set(String(loc.location_id), loc);
    }

    const folderStart = dollars(cents(config?.folder_start));
    const current = [];
    const flags = [];
    const negativeLocs = [];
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
        negativeLocs.push({ location_id: locId, name: v?.name || base.name || locId, card: dollars(cents(v.cardEstimate)) });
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
    // Only alert on a card that has JUST gone negative: re-sending the same
    // "gone negative" line every 30 minutes is not a change.
    for (const neg of negativeLocs) {
      const before = prevByLoc.get(neg.location_id);
      const wasNegative = before && Number.isFinite(Number(before.card)) && Number(before.card) < 0;
      // OWNER REPORT (Dec 4 2026): "Just got one for Londonderry that said the
      // Londonderry card was negative but it's actually not negative in the app
      // or on the Square card." A Square card has no overdraft, so a negative
      // figure is always the ESTIMATE (C.O.D charges running ahead of the
      // true-up baseline), never the real card. Say exactly that and quote the
      // estimate, so the line can never be read as a real negative balance.
      if (!wasNegative) {
        flags.push(`${neg.name}'s card estimate is ${neg.card.toFixed(2)} (below zero): C.O.D charges are running ahead of the true-up baseline. The Square card itself cannot go negative — check the card on Square before acting.`);
      }
    }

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
    // ── FOLDER TOTAL (owner request Dec 3 2026: "let's add the folder in there
    // as well underneath the Londonderry card") ───────────────────────────────
    // Same rule as the Balances page: config folder_start + every delivery
    // credit's folder slice + the owner's own folder moves since the true-up.
    const FOLDER_KEY = '__folder';
    const folderBalanceOf = () => {
      let totalCents = Math.round(Number(config?.folder_start || 0) * 100);
      for (const pair of (bodyDeliveryCredits || [])) {
        const val = Array.isArray(pair) ? pair[1] : pair;
        totalCents += Math.round(Number(val?.folder || 0) * 100);
      }
      const since = config?.trued_up_at ? new Date(config.trued_up_at).getTime() : null;
      for (const t of (Array.isArray(config?.manual_transfers) ? config.manual_transfers : [])) {
        const c = Math.round(Number(t?.amount_cents || 0));
        if (!(c > 0)) continue;
        const from = String(t?.from || '');
        const to = String(t?.to || '');
        if (!from && !to) continue;
        const at = t?.at ? new Date(t.at).getTime() : null;
        if (since != null && !(at != null && at >= since)) continue;
        if (to === FOLDER_KEY) totalCents += c;
        if (from === FOLDER_KEY) totalCents -= c;
      }
      return dollars(totalCents);
    };
    const folderBalance = folderBalanceOf();

    // ── MESSAGE LAYOUT (owner request Dec 3 2026) ───────────────────────────
    // "putting each card on a separate line" and then "only give me the values
    // that have changed. Meaning if the card value for each of the stores has
    // changed then only those changed stores values get sent same with the loan
    // [and] if a loan value hasn't changed since the last report then don't send
    // the loan value. And let's add the folder in there as well underneath the
    // Londonderry card."
    // So: one line per problem, then ONLY the values that moved (card line, then
    // its loan line), then the folder last. Anything unchanged is left out.
    // Thousands separators: the owner reads these as money, and "$2,426.52"
    // scans far faster than "$2426.52".
    const amountText = (n) => Math.abs(Number(n || 0)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const money = (v) => {
      const n = Number(v || 0);
      return `${n < 0 ? '-' : ''}$${amountText(n)}`;
    };
    const moveText = (v) => {
      const n = Number(v || 0);
      if (Math.round(n * 100) === 0) return '';
      return `, ${n < 0 ? 'down' : 'up'} $${amountText(n)} since the last check`;
    };
    const deltaByLoc = new Map(deltas.map((d) => [String(d.location_id), d]));
    const messageLines = [];
    for (const flag of flags) messageLines.push(flag);
    for (const loc of current) {
      const d = deltaByLoc.get(String(loc.location_id));
      const dCard = d ? Number(d.dCard) : null;
      const dLoan = d ? Number(d.dLoan) : null;
      const cardChanged = dCard !== null && Math.round(dCard * 100) !== 0;
      const loanChanged = dLoan !== null && Math.round(dLoan * 100) !== 0;
      if (cardChanged) {
        messageLines.push(`${loc.name}: ${money(loc.card)}${moveText(dCard)}`);
      }
      if (loanChanged) {
        // The loan line only carries a bare "Loan:" when its store's card line
        // sits directly above it; otherwise it names the store so the number is
        // never orphaned.
        messageLines.push(`${cardChanged ? 'Loan' : `${loc.name} loan`}: ${money(loc.loan)}${moveText(dLoan)}`);
      }
    }
    const prevFolder = prev && Number.isFinite(Number(prev.folder_balance)) ? Number(prev.folder_balance) : null;
    const dFolder = prevFolder == null ? null : dollars(cents(folderBalance) - cents(prevFolder));
    if (dFolder === null || Math.round(dFolder * 100) !== 0) {
      messageLines.push(`Folder: ${money(folderBalance)}${moveText(dFolder)}`);
    }
    const message = messageLines.join('\n');

    // Lean snapshot: only the fields a later run actually reads (locations[].card
    // and .loan for the negative/delta checks, name for the wording, folder_start
    // and folder_balance for the folder checks). Storing the full `current` rows
    // (level, card_start, loan_start, per-location deltas) doubled every entry for
    // nothing and is what pushed the record past the broadcast limit.
    const snapshot = {
      at: computedAt,
      folder_start: folderStart,
      folder_balance: folderBalance,
      locations: (current || []).map((l) => ({
        location_id: l.location_id,
        name: l.name,
        card: l.card,
        loan: l.loan,
      })),
      deltas,
    };
    const nextHistory = [...history, snapshot].slice(-MAX_SNAPSHOTS);
    // OBJECT, NOT A STRING (owner report Dec 11 2026: "that last Square balances
    // you just sent is a bit off of what is actually on the Square Balances
    // page"). AppSettings.setting_value is declared `type: object` in the entity
    // schema, so writing JSON.stringify(...) into it fails validation. Every
    // write was swallowed by the catch below, so no square_balance_watch row
    // ever existed: `history` was always empty, `prev` was always null, and the
    // watcher could never report a delta or remember that a card had already
    // gone negative. It re-sent the same negative-card lines every 30 minutes
    // with no "since the last check" wording, which is exactly what the owner
    // saw. Every other AppSettings writer in the app passes an object.
    const payload = { snapshots: nextHistory, updated_at: new Date().toISOString() };
    let snapshotSaved = false;
    try {
      if (watchRecordId) {
        await base44.asServiceRole.entities.AppSettings.update(watchRecordId, { setting_value: payload });
      } else {
        await base44.asServiceRole.entities.AppSettings.create({ setting_key: WATCH_KEY, setting_value: payload });
      }
      snapshotSaved = true;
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
      folder_balance: folderBalance,
      hasNews: message.length > 0,
      flagCount: flags.length,
      snapshotCount: nextHistory.length,
      // Surfaced so a silent write failure can never look like a healthy watch
      // again: without memory the deltas and the re-alert suppression are dead.
      snapshotSaved,
    });
  } catch (error) {
    console.log('[squareBalanceWatch] error:', error?.message || error);
    return Response.json({ error: error?.message || 'Watch failed' }, { status: 500 });
  }
});
