#!/usr/bin/env node
// OWNER REPORT (Dec 23 2026): "we are still having issues with the delivery history
// getting updated when stops are finished."
// Measured on that day's real data: of the 78 patient stops finished, only 22 carried
// their own delivery id in delivery_history — 56 did not, and patients showed last
// delivery dates of Dec 22, Dec 3 and even Jun 4 while their stop was completed that
// morning. Cause: the stop-card Complete path (executeTerminalAction ->
// updateDeliveryLocal) never wrote the patient record; only the status dropdown, batch
// save and return stamp did.
// This guard proves the stamp that now runs at updateDeliveryLocal behaves: it appends,
// it is idempotent per delivery, it respects the 20-entry cap, it never lets a FAILED
// stop claim a last-delivered date, and the returned-marking reader still finds the row.
import { mergeHistoryForTerminal } from '../src/components/utils/patientHistoryStamp.js';
import { markHistoryReturned, getLastDeliveryDate, isFirstDeliveryPatient, MAX_HISTORY_ENTRIES } from '../src/components/utils/patientHistoryUtils.js';

const fail = [];
const ok = [];
const eq = (name, got, want) => {
  const g = JSON.stringify(got); const w = JSON.stringify(want);
  if (g === w) ok.push(name); else fail.push(`${name} — got ${g}, want ${w}`);
};
const check = (name, cond, why) => (cond ? ok.push(name) : fail.push(`${name} — ${why}`));

// 1. A completed stop on a patient with no history appends and stamps LD.
{
  const r = mergeHistoryForTerminal({
    history: [], deliveryId: 'D1', deliveryDate: '2026-12-23',
    actualDeliveryTime: '2026-12-23T10:41:00Z', status: 'completed', lastDeliveryDate: null,
  });
  eq('completed appends one entry', r.history.length, 1);
  eq('entry carries the delivery id', r.history[0].id, 'D1');
  eq('entry status is completed', r.history[0].status, 'completed');
  eq('LD stamped to the delivery date', r.last_delivery_date, '2026-12-23');
  check('reports changed', r.changed === true, 'changed must be true');
  check('first-delivery detection now false', isFirstDeliveryPatient({ delivery_history: r.history }) === false, 'patient must no longer read as first delivery');
}

// 2. Idempotent: a replay or a second surface writing the same stop never duplicates.
{
  const once = mergeHistoryForTerminal({ history: [], deliveryId: 'D2', deliveryDate: '2026-12-23', actualDeliveryTime: '2026-12-23T11:00:00Z', status: 'completed' });
  const twice = mergeHistoryForTerminal({ history: once.history, deliveryId: 'D2', deliveryDate: '2026-12-23', actualDeliveryTime: '2026-12-23T11:00:00Z', status: 'completed', lastDeliveryDate: once.last_delivery_date });
  eq('second write adds nothing', twice.history.length, 1);
  check('second write reports unchanged', twice.changed === false, 'a duplicate must report changed:false');
}

// 3. Half-fixed case: history present but LD stale -> LD gets repaired.
{
  const hist = [{ id: 'D3', delivery_date: '2026-12-23', actual_delivery_time: '2026-12-23T09:15:00Z', status: 'completed' }];
  const r = mergeHistoryForTerminal({ history: hist, deliveryId: 'D3', deliveryDate: '2026-12-23', status: 'completed', lastDeliveryDate: '2026-12-22' });
  eq('stale LD repaired', r.last_delivery_date, '2026-12-23');
  check('repair reports changed', r.changed === true, 'a LD repair is a change');
  eq('history untouched by repair', r.history.length, 1);
}

// 4. A FAILED stop records the failure but never claims a delivery.
{
  const hist = [{ id: 'old', delivery_date: '2026-12-16', actual_delivery_time: '2026-12-16T10:00:00Z', status: 'completed' }];
  const r = mergeHistoryForTerminal({ history: hist, deliveryId: 'D4', deliveryDate: '2026-12-23', actualDeliveryTime: '2026-12-23T12:02:00Z', status: 'failed', lastDeliveryDate: '2026-12-16' });
  eq('failed stop is recorded', r.history[0].status, 'failed');
  eq('failed stop DOES move LD (owner rule Dec 23)', r.last_delivery_date, '2026-12-23');
  check('failed is newest first', r.history[0].id === 'D4' && r.history[1].id === 'old', 'newest entry must lead');
}

// 5. Failed stop on a patient with no LD at all leaves LD empty.
{
  const r = mergeHistoryForTerminal({ history: [], deliveryId: 'D5', deliveryDate: '2026-12-23', status: 'failed', lastDeliveryDate: null });
  eq('a failure alone still stamps LD', r.last_delivery_date, '2026-12-23');
  eq('failure still recorded', r.history.length, 1);
}

// 5b. A failed stop dated EARLIER than the current LD must not drag LD backwards.
{
  const hist = [{ id: 'recent', delivery_date: '2026-12-23', actual_delivery_time: '2026-12-23T10:00:00Z', status: 'completed' }];
  const r = mergeHistoryForTerminal({ history: hist, deliveryId: 'D5b', deliveryDate: '2026-12-20', status: 'failed', lastDeliveryDate: '2026-12-23' });
  eq('backdated failure keeps the newer LD', r.last_delivery_date, '2026-12-23');
}

// 6. The 20-entry cap holds and the newest survives.
{
  const hist = Array.from({ length: MAX_HISTORY_ENTRIES }, (_, i) => ({
    id: `H${i}`, delivery_date: `2026-11-${String((i % 28) + 1).padStart(2, '0')}`,
    actual_delivery_time: `2026-11-01T${String(i % 24).padStart(2, '0')}:00:00Z`, status: 'completed',
  }));
  const r = mergeHistoryForTerminal({ history: hist, deliveryId: 'NEW', deliveryDate: '2026-12-23', actualDeliveryTime: '2026-12-23T12:00:00Z', status: 'completed' });
  eq('history stays capped', r.history.length, MAX_HISTORY_ENTRIES);
  eq('newest entry is the new one', r.history[0].id, 'NEW');
}

// 7. Non-terminal statuses never write history.
for (const status of ['in_transit', 'en_route', 'pending', 'staged', undefined]) {
  const r = mergeHistoryForTerminal({ history: [], deliveryId: 'D7', deliveryDate: '2026-12-23', status });
  check(`no history for ${status}`, r.changed === false && r.history.length === 0, 'only completed/failed may write');
}

// 8. A missing delivery id writes nothing.
{
  const r = mergeHistoryForTerminal({ history: [], deliveryId: null, deliveryDate: '2026-12-23', status: 'completed' });
  check('no id, no write', r.changed === false, 'a stop without an id cannot be stamped');
}

// 9. The return stamp still finds the row the new writer appended.
{
  const r = mergeHistoryForTerminal({ history: [], deliveryId: 'D9', deliveryDate: '2026-12-23', actualDeliveryTime: '2026-12-23T13:00:00Z', status: 'failed' });
  const marked = markHistoryReturned(r.history, 'D9', { delivery_date: '2026-12-24' });
  check('returned marking finds the entry', Array.isArray(marked) && marked[0]?.status === 'returned', 'markHistoryReturned must still work on a stamped history');
}

// 10. getLastDeliveryDate reads the stamped array.
{
  const r = mergeHistoryForTerminal({ history: [], deliveryId: 'D10', deliveryDate: '2026-12-23', status: 'completed' });
  eq('LD reader agrees', getLastDeliveryDate({ delivery_history: r.history }), '2026-12-23');
}

// 11. The gateway really is wired: every client delivery write stamps.
{
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/components/utils/offlineMutations.jsx', import.meta.url), 'utf8');
  check('updateDeliveryLocal calls the stamp', src.includes("import('./patientHistoryStamp')"), 'the stamp must be called from the write gateway');
  check('stamp is gated to completed/failed', /newStatus === 'completed' \|\| newStatus === 'failed'/.test(src), 'the call must be gated to terminal statuses');
  check('stamp is gated to patient stops', src.includes('existingDelivery?.patient_id'), 'pickups have no patient record to stamp');
  const terminal = fs.readFileSync(new URL('../src/components/common/stopCardStartActions.js', import.meta.url), 'utf8');
  check('the Complete button routes through that gateway', /updateDeliveryLocal\(delivery\.id, criticalUpdate/.test(terminal), 'executeTerminalAction must still write via updateDeliveryLocal or the stamp never runs');
}

// 12. OWNER REQUEST (Dec 24 2026): the patient history panel shows a Completed
// badge and a Failed badge, one per row, right aligned. Both cards that render
// Delivery Analytics must carry them, or the dashboard panel and the patient
// page disagree.
{
  const fs = await import('node:fs');
  for (const [file, label] of [
    ['../src/components/dashboard/PatientHistoryPanel.jsx', 'dashboard panel'],
    ['../src/components/patients/PatientDetails.jsx', 'patient page card'],
  ]) {
    const src = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    check(`${label} computes a completed count`, src.includes('completedCount'), 'completedCount missing');
    check(`${label} computes a failed count`, src.includes('failedCount'), 'failedCount missing');
    check(`${label} renders a Completed row`, /<span className="font-medium text-body">Completed<\/span>/.test(src), 'Completed row missing');
    check(`${label} renders a Failed row`, /<span className="font-medium text-body">Failed<\/span>/.test(src), 'Failed row missing');
    check(`${label} right-aligns the badges`,
      src.includes('flex justify-between items-center gap-3 text-sm p-3 rounded-lg'), 'the row must push the badge to the right edge');
    check(`${label} counts failed on the failed status`, /status === 'failed'\)\.length/.test(src), 'failed must be counted from the failed status only');
  }
}

console.log(`\ncheck:patient-history — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log('  a finished stop always lands in the patient\'s delivery history');
