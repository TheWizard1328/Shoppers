// Guard: exactly one non-terminal stop may hold the next-delivery flag.
// Owner report Dec 28 2026: after creating a return, the flag was cleared and a
// re-optimize did not restart it on the correct stop, and sometimes TWO stops
// carried the flag, which made the optimization inconsistent before the
// polylines were generated and left the polylines drawn wrong.
import { normalizeNextFlagExclusive } from '../src/components/utils/nextFlagNormalize.js';

let failed = 0;
const ok = (name, cond, extra) => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`); failed++; }
};
const D = (id, order, status = 'in_transit', isNext = false) => ({
  id, stop_order: order, status, isNextDelivery: isNext, stop_id: id.toUpperCase(),
});

// ── two flags: keep the EARLIEST open stop, clear the other ──────────────────
{
  const deliveries = [D('c', 3, 'in_transit', true), D('a', 1, 'in_transit', true), D('b', 2)];
  const batch = [];
  const r = normalizeNextFlagExclusive({ deliveries, writeBatch: batch });
  ok('duplicate flags are detected', r.changed === true);
  ok('the earliest open stop keeps the flag', r.keptId === 'a', r.keptId);
  ok('exactly one stop is flagged afterwards',
    r.deliveries.filter((d) => d.isNextDelivery === true).length === 1);
  ok('the loser is written as an explicit false',
    batch.some((w) => w.id === 'c' && w.data.isNextDelivery === false));
  ok('the winner is written as an explicit true',
    batch.some((w) => w.id === 'a' && w.data.isNextDelivery === true));
  ok('one duplicate was cleared', r.cleared === 1);
}

// ── no flag at all: elect the earliest open stop (the re-optimize case) ─────
{
  const deliveries = [D('c', 3), D('a', 1), D('b', 2)];
  const batch = [];
  const r = normalizeNextFlagExclusive({ deliveries, writeBatch: batch });
  ok('an empty route elects the earliest open stop', r.elected === true && r.keptId === 'a');
  ok('the election is written to the batch',
    batch.some((w) => w.id === 'a' && w.data.isNextDelivery === true));
}

// ── a flag the batch never touches still counts as a duplicate ──────────────
{
  const deliveries = [D('a', 1, 'in_transit', true), D('b', 2)];
  const batch = [{ id: 'b', data: { isNextDelivery: true } }];
  const r = normalizeNextFlagExclusive({ deliveries, writeBatch: batch });
  ok('a batch-vs-existing duplicate is caught', r.keptId === 'a' && r.cleared === 1);
  ok('the batch entry is flipped to false',
    batch.find((w) => w.id === 'b').data.isNextDelivery === false);
}

// ── exactly one flag: left completely alone ─────────────────────────────────
{
  const deliveries = [D('a', 1), D('b', 2, 'in_transit', true)];
  const batch = [];
  const r = normalizeNextFlagExclusive({ deliveries, writeBatch: batch });
  ok('a single correct flag is untouched', r.changed === false && r.keptId === 'b');
  ok('no batch writes are invented', batch.length === 0);
}

// ── terminal stops are never elected or counted ─────────────────────────────
{
  const deliveries = [D('x', 1, 'completed', true), D('y', 2, 'failed'), D('b', 3)];
  const batch = [];
  const r = normalizeNextFlagExclusive({ deliveries, writeBatch: batch });
  ok('a finished stop cannot hold the next flag', r.keptId === 'b' && r.elected === true);
  ok('the finished stop is cleared',
    r.deliveries.find((d) => d.id === 'x').isNextDelivery === false);
}

// ── the two deliberate exemptions ───────────────────────────────────────────
{
  const deliveries = [D('a', 1, 'in_transit', true), D('b', 2, 'in_transit', true)];
  const r1 = normalizeNextFlagExclusive({ deliveries, writeBatch: [], clearNextDeliveryLock: true });
  ok('Return/Retry contest mode owns its own election', r1.changed === false);
  const emptyRoute = [D('a', 1), D('b', 2)];
  const r2 = normalizeNextFlagExclusive({ deliveries: emptyRoute, writeBatch: [], electWhenEmpty: false });
  ok('an empty-flag route can be left empty on request', r2.changed === false);
  const r3 = normalizeNextFlagExclusive({ deliveries: emptyRoute, writeBatch: [] });
  ok('the same route elects one when election is allowed', r3.changed === true && r3.keptId === 'a');
}

console.log(`\ncheck:next-flag-exclusive — ${failed === 0 ? 'all passed' : `${failed} failed`}`);
process.exit(failed === 0 ? 0 : 1);
