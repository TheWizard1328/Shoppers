import React, { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, FileDown } from "lucide-react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, CartesianGrid, ResponsiveContainer, Legend } from "recharts";
import { jsPDF } from "jspdf";
import { getLedgerEntriesOffline } from "@/components/utils/squareLedgerOfflineManager";
import { base44 } from "@/api/base44Client";
import { edmontonBusinessDayKey, parseAnyTimestamp } from "@/components/utils/albertaTime";

/**
 * Store fees-by-day panel (owner spec, Oct 27 2026):
 * tap a store card on the Square Balance page → expandable panel with a month
 * selector showing, for each day of the selected month, the total Square fee
 * and Loan fee for all COLLECTED CODs on that card.
 *
 * Data source: the local offline ledger mirror (square_ledger IDB store) —
 * the Editor syncs it regularly, so this panel costs ZERO API calls. Each
 * ledger entry for a card collection carries its own fee_cents/loan_cents
 * split; combined swipes are ALREADY split per-COD by squareLedgerSync (the
 * split children sum exactly to the whole swipe's fees), so summing entries
 * never double-counts a multi-COD swipe — the "counted once" rule falls out
 * of the data model. Distinct swipe count (tx key before the ':' suffix)
 * surfaces the combination.
 */

const txKeyOf = (raw) => String(raw || '').replace(/:[^:]*$/, '');

// COD ITEM COUNT PER ROW (owner request Dec 3 2026: "back fill the Swipes counts
// for Jan to Pres"). Before the sync started splitting a combined swipe into
// child rows, ONE payment carried several CODs in a single row whose
// cod_item_name is comma-joined ("01/02(BD)-Cheryl De Souza, 01/02(BD)-Ann
// Lee"). Counting rows made those months read as one COD per swipe, so the
// swipes column had nothing to compare against. The COD count now comes from
// the names; the swipe count stays one per payment id.
const COD_NAME_RE = /\d{1,2}\/\d{1,2}\([A-Z]{2,3}\)/;
const codsInRow = (e) => {
  let n = 0;
  for (const seg of String(e?.cod_item_name || '').split(',')) {
    if (COD_NAME_RE.test(seg)) n += 1;
  }
  return n || 1;
};

/**
 * OWNER REQUEST (Dec 3 2026): "we will need those months back filled for the
 * records for 2026." The January-June 2026 ledger rows were backfilled from
 * Square after the fact, so they carry the COD item name ("01/02(BD)-Cheryl De
 * Souza") but no delivery_id, which left sale_class at 'other_sale'. They are
 * real COD collections all the same, so this panel treats a collected card row
 * as COD either by its sale_class or by its COD item name. Nothing is
 * re-stamped on the ledger, so no other view changes behaviour.
 */
const COD_ITEM_NAME_RE = /\d{1,2}\/\d{1,2}\([A-Z]{2,3}\)/;
const isCodCollectionRow = (e) =>
  String(e?.sale_class || '') === 'cod_collection' ||
  COD_ITEM_NAME_RE.test(String(e?.cod_item_name || ''));
// OWNER REQUEST (Dec 7 2026): "i need all of these figures on the Fees by month
// properly comma separated." Every money figure in the summary cards, the month
// and day tables, the chart tooltip and the PDF export goes through these two
// helpers, so thousands separators are applied once, here.
const fmtDollars = (v) => `$${Number(v || 0).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const money = (cents) => fmtDollars(Math.max(0, Number(cents) || 0) / 100);
const cnt = (n) => Number(n || 0).toLocaleString('en-CA');

// SELECTABLE MONTH RANGE (owner report Dec 18 2026: "the Fees by Day view only
// shows May 1 2026 to present but the Fees by Month does show data for the
// entire year"). The day table's month dropdown was capped at the last 8 months,
// so May was the earliest month it could even ask for while the year graph
// happily drew Jan-Apr. It now runs back to MONTH_FLOOR and stops there: the owner
// only started using Square around Dec 2025 and wants nothing before Jan 2026
// ("it is showing every month from now to Jan 2025 i only need it to start from
// Jan 2026"), so 24 stays only as a hard safety cap.
const MONTHS_BACK = 24;
const MONTH_FLOOR = '2026-01';

const monthKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const monthLabel = (mk) => {
  const [y, m] = mk.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('en-CA', { month: 'long', year: 'numeric' });
};
const daysInMonth = (mk) => {
  const [y, m] = mk.split('-').map(Number);
  return new Date(y, m, 0).getDate();
};

export default function StoreFeesByDay({ locationId, locationName, locations, viewMode = "month" }) {
  const isYear = viewMode === "year";
  // STORE SELECTOR (owner spec Oct 27 2026 night): checkboxes so the dialog
  // can show another card (or a COMBINED view of several cards) without
  // closing and reopening it. Starts with the card that opened the dialog;
  // re-syncs if the dialog is reopened for a different card.
  const locList = useMemo(
    () => (Array.isArray(locations) ? locations.filter((l) => l?.location_id) : []),
    [locations]
  );
  const [selectedIds, setSelectedIds] = useState(() => new Set([String(locationId)]));
  const locIdRef = useRef(locationId);
  useEffect(() => {
    if (locIdRef.current !== locationId) {
      locIdRef.current = locationId;
      setSelectedIds(new Set([String(locationId)]));
    }
  }, [locationId]);
  const selectedNames = useMemo(
    () => locList.filter((l) => selectedIds.has(String(l.location_id))).map((l) => l.name || l.location_id),
    [locList, selectedIds]
  );
  const headerLabel = selectedNames.length === 1 ? (selectedNames[0] || 'Card')
    : selectedNames.length > 1 ? `${selectedNames.length} stores` : (locationName || 'Card');
  const toggleLoc = (id) => {
    setSelectedIds((prev) => {
      const key = String(id);
      const next = new Set(prev);
      if (next.has(key)) { if (next.size > 1) next.delete(key); } // keep ≥1 checked
      else next.add(key);
      return next;
    });
  };
  const [entries, setEntries] = useState(null);
  const [loading, setLoading] = useState(true);
  const [month, setMonth] = useState(() => monthKey(new Date()));
  // YEAR VIEW (owner spec Oct 28 2026): month-by-month graph per store for a
  // full calendar year. Fetches the year's cod_collection ledger rows once
  // per year selection (paged) and keeps them in their own state so the
  // single-month view's cache is never disturbed.
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [yearEntries, setYearEntries] = useState(null);
  const [yearLoading, setYearLoading] = useState(false);
  const [yearMetric, setYearMetric] = useState('feeC'); // graph metric
  useEffect(() => {
    if (!isYear) return undefined;
    let alive = true;
    (async () => {
      setYearLoading(true);
      // Instant prefill from the offline mirror (zero API calls).
      const offline = await getLedgerEntriesOffline().catch(() => []);
      if (alive) setYearEntries(offline || []);
      try {
        // Pad 2 days into the next year: late-night Edmonton collections on
        // Dec 31 land after the UTC boundary; the month bucket filter below
        // discards out-of-year days.
        const since = `${year}-01-01T00:00:00.000Z`;
        const until = new Date(Date.UTC(year + 1, 0, 2)).toISOString();
        const out = [];
        for (let page = 0; page < 40; page++) {
          const rows = await base44.entities.SquareLedgerEntry.filter(
            { entry_kind: 'collected', occurred_at: { $gte: since, $lte: until } },
            'created_date', 500, out.length
          ).catch(() => []);
          const list = rows || [];
          out.push(...list);
          if (list.length < 500) break;
        }
        if (alive && out.length) {
          setYearEntries((prev) => {
            const serverIds = new Set(out.map((r) => String(r?.square_id || '')));
            const kept = (Array.isArray(prev) ? prev : []).filter((r) => !serverIds.has(String(r?.square_id || '')));
            return [...kept, ...out];
          });
        }
      } catch (err) {
        console.warn('[StoreFeesByDay] year ledger fetch failed (using offline mirror):', err?.message || err);
      }
      if (alive) setYearLoading(false);
    })();
    return () => { alive = false; };
  }, [isYear, year]);

  const yearOptions = useMemo(() => {
    const y = new Date().getFullYear();
    return [y, y - 1, y - 2];
  }, []);

  // Per selected store × month aggregate (same CARD / COMPLETED / collected
  // filters as the day view, so both views always agree).
  const yearData = useMemo(() => {
    // LEGEND ORDER = CHECKBOX ORDER (owner request Dec 18 2026: "i need the cards
    // sorted in the same order as the selection checkboxes on the by month graph
    // legend"). selectedIds is a Set, so [...selectedIds] came out in the order the
    // boxes were TICKED (the card that opened the dialog first), which put the
    // legend, its colours and the bars in a different order than the grid above.
    // Walking locList instead keeps every legend entry, bar and colour slot on the
    // same row/column as its checkbox.
    const ids = locList
      .filter((l) => selectedIds.has(String(l.location_id)))
      .map((l) => String(l.location_id));
    const blank = () => ({ amountC: 0, feeC: 0, folderC: 0, loanC: 0, cods: 0, swipeSet: new Set() });
    const perStore = new Map(ids.map((id) => [id, Array.from({ length: 12 }, blank)]));
    const total = Array.from({ length: 12 }, blank);
    for (const e of yearEntries || []) {
      if (!e?.occurred_at) continue;
      const lid = String(e.location_id || '');
      if (!perStore.has(lid)) continue;
      if (!isCodCollectionRow(e)) continue;
      if (String(e.entry_kind || '') !== 'collected') continue;
      if (String(e.tender_type || '').toUpperCase() !== 'CARD') continue;
      if (String(e.status || '').toUpperCase() !== 'COMPLETED') continue;
      const day = edmontonBusinessDayKey(parseAnyTimestamp(e.occurred_at));
      if (!day || !day.startsWith(`${year}-`)) continue;
      const mi = Number(day.slice(5, 7)) - 1;
      if (!(mi >= 0 && mi < 12)) continue;
      const feeC = Math.round(Number(e.fee_cents || 0));
      const folderC = Math.round(Number(e.folder_cents || 0));
      const loanC = Math.round(Number(e.loan_cents || 0));
      if (feeC <= 0 && folderC <= 0 && loanC <= 0) continue;
      const amt = Math.max(0, Math.round(Number(e.amount_cents || 0)));
      for (const b of [perStore.get(lid)[mi], total[mi]]) {
        b.amountC += amt; b.feeC += feeC; b.folderC += folderC; b.loanC += loanC; b.cods += codsInRow(e);
        b.swipeSet.add(txKeyOf(e.square_id));
      }
    }
    const fin = (b) => ({ amountC: b.amountC, feeC: b.feeC, folderC: b.folderC, loanC: b.loanC, cods: b.cods, swipes: b.swipeSet.size });
    const monthsTotal = total.map(fin);
    const yearTotals = monthsTotal.reduce((a, m) => ({
      amountC: a.amountC + m.amountC, feeC: a.feeC + m.feeC, folderC: a.folderC + m.folderC,
      loanC: a.loanC + m.loanC, cods: a.cods + m.cods, swipes: a.swipes + m.swipes,
    }), { amountC: 0, feeC: 0, folderC: 0, loanC: 0, cods: 0, swipes: 0 });
    return {
      monthsTotal,
      yearTotals,
      perStore: ids.map((id) => ({ id, months: perStore.get(id).map(fin) })),
    };
  }, [yearEntries, selectedIds, year, locList]);

  const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const METRICS = [
    { key: 'amountC', label: 'Collected', color: '#10b981' },
    { key: 'feeC', label: 'Square fees', color: '#14b8a6' },
    { key: 'folderC', label: 'Folder fees', color: '#8b5cf6' },
    { key: 'loanC', label: 'Loan fees', color: '#f59e0b' },
  ];
  const STORE_COLORS = ['#14b8a6', '#8b5cf6', '#f59e0b', '#3b82f6', '#ec4899', '#10b981'];
  const nameOf = (id) => (locList.find((l) => String(l.location_id) === String(id))?.name) || id;

  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true);
      // Instant prefill from the offline mirror (zero API calls).
      const rows = await getLedgerEntriesOffline().catch(() => []);
      if (alive) { setEntries(rows || []); setLoading(false); }
      // OWNER FIX (Oct 27 2026, "fees all $0.00"): the offline mirror is
      // written ONLY by the owner-gated SquareSyncAudit page — on any device
      // that hasn't synced the audit page, the mirror is empty and every
      // day showed $0.00 even though the server ledger has correct fee
      // splits. Fetch the SELECTED MONTH's cod_collection ledger rows from
      // the entity API (owner-only panel, ~1-2 paged calls per month
      // selection). Server rows are authoritative for the month; offline
      // rows outside the month are kept so past months still render from
      // the mirror without refetching.
      try {
        const [y, m] = month.split('-').map(Number);
        // Month window in UTC, padded 2 days into the next month: late-night
        // Edmonton collections on the month's last day land after the UTC
        // boundary; the day-bucket filter below discards out-of-month days.
        const until = new Date(Date.UTC(y, m, 2)).toISOString();
        const out = [];
        for (let page = 0; page < 10; page++) {
          const rows = await base44.entities.SquareLedgerEntry.filter(
            { entry_kind: 'collected', occurred_at: { $gte: `${month}-01T00:00:00.000Z`, $lte: until } },
            'created_date', 500, out.length
          ).catch(() => []);
          const list = rows || [];
          out.push(...list);
          if (list.length < 500) break;
        }
        if (alive) {
          setEntries((prev) => {
            const prevRows = Array.isArray(prev) ? prev : [];
            const serverIds = new Set(out.map((r) => String(r?.square_id || '')));
            const keptOffline = prevRows.filter((r) =>
              !serverIds.has(String(r?.square_id || '')) && String(r?.occurred_at || '') < `${month}-01`);
            return [...keptOffline, ...out];
          });
        }
      } catch (err) {
        // Offline / rate-limited: the offline prefill stays as-is.
        console.warn('[StoreFeesByDay] month ledger fetch failed (using offline mirror):', err?.message || err);
      }
    })();
    return () => { alive = false; };
  }, [locationId, month]);

  const monthOptions = useMemo(() => {
    const now = new Date();
    const out = [];
    for (let i = 0; i < MONTHS_BACK; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const k = monthKey(d);
      if (k < MONTH_FLOOR) break;
      out.push(k);
    }
    return out;
  }, []);

  // EXPORT TO PDF (owner spec Oct 27 2026 night): plain jsPDF table —
  // header block (stores + month + totals) then the same Day / Collected /
  // Square fees / Loan fees / CODs rows the dialog shows.
  const exportYearPdf = () => {
    try {
      const doc = new jsPDF();
      doc.setFontSize(13).setFont('helvetica', 'bold');
      doc.text(`Fees by Month — ${selectedNames.join(', ') || (locationName || 'Card')}`, 14, 16);
      doc.setFontSize(11).setFont('helvetica', 'normal');
      doc.text(String(year), 14, 22);
      doc.setFontSize(9);
      const yt = yearData.yearTotals;
      doc.text(
        `Collected: ${money(yt.amountC)}    Square fees: ${money(yt.feeC)}    Folder fees: ${money(yt.folderC)}    Loan fees: ${money(yt.loanC)}    CODs: ${cnt(yt.cods)} (${cnt(yt.swipes)} swipes)`,
        14, 28
      );
      const cols = [14, 66, 100, 134, 168, 196];
      let y = 36;
      const header = () => {
        doc.setFont('helvetica', 'bold');
        doc.text('Month', cols[0], y);
        doc.text('Collected', cols[1], y, { align: 'right' });
        doc.text('Square fees', cols[2], y, { align: 'right' });
        doc.text('Folder fees', cols[3], y, { align: 'right' });
        doc.text('Loan fees', cols[4], y, { align: 'right' });
        doc.text('CODs', cols[5], y, { align: 'right' });
        doc.setFont('helvetica', 'normal');
        y += 3; doc.line(14, y, 196, y); y += 5;
      };
      const rowOf = (label, m, bold = false) => {
        if (y > 280) { doc.addPage(); y = 20; header(); }
        const empty = m.cods === 0;
        if (bold) doc.setFont('helvetica', 'bold');
        doc.text(label, cols[0], y);
        doc.text(empty ? '—' : money(m.amountC), cols[1], y, { align: 'right' });
        doc.text(empty ? '—' : money(m.feeC), cols[2], y, { align: 'right' });
        doc.text(empty ? '—' : money(m.folderC), cols[3], y, { align: 'right' });
        doc.text(empty ? '—' : money(m.loanC), cols[4], y, { align: 'right' });
        doc.text(empty ? '—' : cnt(m.cods), cols[5], y, { align: 'right' });
        if (bold) doc.setFont('helvetica', 'normal');
        y += 5;
      };
      // One block per selected store (month by month), then the combined
      // block when more than one store is selected.
      for (const st of yearData.perStore) {
        if (y > 250) { doc.addPage(); y = 20; }
        doc.setFont('helvetica', 'bold'); doc.setFontSize(10);
        doc.text(nameOf(st.id), 14, y); y += 5;
        doc.setFontSize(9); doc.setFont('helvetica', 'normal');
        header();
        st.months.forEach((m, i) => rowOf(SHORT_MONTHS[i], m));
        y += 4;
      }
      if (yearData.perStore.length > 1) {
        if (y > 250) { doc.addPage(); y = 20; }
        doc.setFont('helvetica', 'bold'); doc.setFontSize(10);
        doc.text('All selected stores', 14, y); y += 5;
        doc.setFontSize(9); doc.setFont('helvetica', 'normal');
        header();
        yearData.monthsTotal.forEach((m, i) => rowOf(SHORT_MONTHS[i], m));
      }
      const slug = (selectedNames.length === 1 ? selectedNames[0] : `${selectedNames.length}-stores`).replace(/[^a-z0-9]+/gi, '-').toLowerCase();
      doc.save(`fees-by-month-${year}-${slug}.pdf`);
    } catch (e) {
      console.error('[StoreFeesByDay] year PDF export failed:', e);
      import('sonner').then(({ toast }) => toast.error('PDF export failed'));
    }
  };

  const exportPdf = () => {
    if (isYear) { exportYearPdf(); return; }
    try {
      const doc = new jsPDF();
      const title = `Fees by Day — ${selectedNames.length ? selectedNames.join(', ') : (locationName || 'Card')}`;
      doc.setFontSize(13).setFont('helvetica', 'bold');
      doc.text(title, 14, 16);
      doc.setFontSize(11).setFont('helvetica', 'normal');
      doc.text(monthLabel(month), 14, 22);
      doc.setFontSize(9);
      doc.text(
        `Collected: ${money(totals.amountC)}    Square fees: ${money(totals.feeC)}    Folder fees: ${money(totals.folderC)}    Loan fees: ${money(totals.loanC)}    CODs: ${cnt(totals.cods)} (${cnt(totals.swipes)} swipes)`,
        14, 28
      );
      // Column x positions (mm) — Day, Collected, Square fees, Folder fees, Loan fees, CODs
      const cols = [14, 66, 100, 134, 168, 196];
      let y = 36;
      doc.setFont('helvetica', 'bold');
      doc.text('Day', cols[0], y);
      doc.text('Collected', cols[1], y, { align: 'right' });
      doc.text('Square fees', cols[2], y, { align: 'right' });
      doc.text('Folder fees', cols[3], y, { align: 'right' });
      doc.text('Loan fees', cols[4], y, { align: 'right' });
      doc.text('CODs', cols[5], y, { align: 'right' });
      doc.setFont('helvetica', 'normal');
      y += 3;
      doc.line(14, y, 196, y);
      y += 5;
      for (const d of days) {
        if (y > 280) { doc.addPage(); y = 20; }
        const empty = d.cods === 0;
        doc.text(String(d.label), cols[0], y);
        doc.text(empty ? '—' : money(d.amountC), cols[1], y, { align: 'right' });
        doc.text(empty ? '—' : money(d.feeC), cols[2], y, { align: 'right' });
        doc.text(empty ? '—' : money(d.folderC), cols[3], y, { align: 'right' });
        doc.text(empty ? '—' : money(d.loanC), cols[4], y, { align: 'right' });
        doc.text(empty ? '—' : (d.swipes && d.swipes < d.cods ? `${cnt(d.cods)} (${cnt(d.swipes)} swipes)` : cnt(d.cods)), cols[5], y, { align: 'right' });
        y += 5;
      }
      const slug = (selectedNames.length === 1 ? selectedNames[0] : `${selectedNames.length}-stores`).replace(/[^a-z0-9]+/gi, '-').toLowerCase();
      doc.save(`fees-by-day-${month}-${slug}.pdf`);
    } catch (e) {
      console.error('[StoreFeesByDay] PDF export failed:', e);
      import('sonner').then(({ toast }) => toast.error('PDF export failed'));
    }
  };

  const { days, totals, maxFeeC } = useMemo(() => {
    const byDay = new Map(); // day -> { feeC, folderC, loanC, cods, amountC, swipes:Set }
    const todayKey = edmontonBusinessDayKey(new Date());
    const dim = daysInMonth(month);
    const mTotals = { feeC: 0, folderC: 0, loanC: 0, cods: 0, amountC: 0, swipes: 0 };
    let maxFee = 0;
    const swipeCount = new Map(); // day -> Set(txKey)

    for (const e of entries || []) {
      if (!e?.occurred_at) continue;
      if (!selectedIds.has(String(e.location_id || ''))) continue;
      if (!isCodCollectionRow(e)) continue;
      if (String(e.entry_kind || '') !== 'collected') continue;
      if (String(e.tender_type || '').toUpperCase() !== 'CARD') continue;
      if (String(e.status || '').toUpperCase() !== 'COMPLETED') continue;
      const day = edmontonBusinessDayKey(parseAnyTimestamp(e.occurred_at));
      if (!day || !day.startsWith(month)) continue;
      const feeC = Math.round(Number(e.fee_cents || 0));
      const folderC = Math.round(Number(e.folder_cents || 0));
      const loanC = Math.round(Number(e.loan_cents || 0));
      if (feeC <= 0 && folderC <= 0 && loanC <= 0) continue;
      if (!byDay.has(day)) byDay.set(day, { feeC: 0, folderC: 0, loanC: 0, cods: 0, amountC: 0 });
      const row = byDay.get(day);
      row.feeC += feeC; row.folderC += folderC; row.loanC += loanC; row.cods += codsInRow(e);
      row.amountC += Math.max(0, Math.round(Number(e.amount_cents || 0)));
      mTotals.amountC += Math.max(0, Math.round(Number(e.amount_cents || 0)));
      if (!swipeCount.has(day)) swipeCount.set(day, new Set());
      swipeCount.get(day).add(txKeyOf(e.square_id));
      mTotals.feeC += feeC; mTotals.folderC += folderC; mTotals.loanC += loanC; mTotals.cods += codsInRow(e);
    }
    for (const [day, set] of swipeCount) {
      if (byDay.has(day)) byDay.get(day).swipes = set.size;
    }
    mTotals.swipes = [...swipeCount.values()].reduce((s, x) => s + x.size, 0);

    const rows = [];
    for (let dIdx = 1; dIdx <= dim; dIdx++) {
      const [y, m] = month.split('-').map(Number);
      const dayKey = `${month}-${String(dIdx).padStart(2, '0')}`;
      if (dayKey > todayKey) break; // future days of the current month
      const data = byDay.get(dayKey) || null;
      if (data) maxFee = Math.max(maxFee, data.feeC);
      const _dd = new Date(y, m - 1, dIdx);
      rows.push({
        dayKey,
        // COMPACT (owner spec Oct 27 2026 night): "Tue 27" instead of
        // "Tue, Oct 27" — narrower Date column, scrollbar stays clear.
        label: `${_dd.toLocaleDateString('en-CA', { weekday: 'short' })} ${dIdx}`,
        feeC: data?.feeC || 0,
        folderC: data?.folderC || 0,
        loanC: data?.loanC || 0,
        cods: data?.cods || 0,
        amountC: data?.amountC || 0,
        swipes: data?.swipes || 0,
      });
    }
    return { days: rows, totals: mTotals, maxFeeC: maxFee };
  }, [entries, selectedIds, month]);

  return (
    <div className="mx-2 mb-2 mt-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/80 dark:bg-slate-800/40 p-2.5 flex-1 min-h-0 flex flex-col">
      {/* Header: title + month selector + PDF export (icon only) */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        {/* OWNER REQUEST (Dec 3 2026): the header must not repeat the store
            name — the store checkboxes right below already show which cards
            are in view. */}
        <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
          {isYear ? `Fees by Month — ${year}` : 'Fees by Day'}
        </span>
        <div className="flex items-center gap-1.5">
          {isYear ? (
            <select
              value={year}
              onChange={(e) => setYear(Number(e.target.value))}
              className="text-xs rounded-md border border-slate-200 dark:border-slate-600 bg-white dark:bg-slate-800 px-1.5 py-1 text-slate-700 dark:text-slate-200"
            >
              {yearOptions.map((y) => (
                <option key={y} value={y}>{y}</option>
              ))}
            </select>
          ) : (
            <select
              value={month}
              onChange={(e) => setMonth(e.target.value)}
              className="text-xs rounded-md border border-slate-200 dark:border-slate-600 bg-white dark:bg-slate-800 px-1.5 py-1 text-slate-700 dark:text-slate-200"
            >
              {monthOptions.map((mk) => (
                <option key={mk} value={mk}>{monthLabel(mk)}</option>
              ))}
            </select>
          )}
          <button
            type="button"
            title="Export to PDF"
            aria-label="Export to PDF"
            onClick={exportPdf}
            className="w-7 h-7 rounded-md border border-slate-200 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-50 hover:border-slate-400 dark:hover:border-slate-500 flex items-center justify-center transition-colors"
          >
            <FileDown className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Store selector checkboxes (owner spec Oct 27 2026 night): pick
          another card — or several at once for a combined view — without
          closing the dialog. The card that opened the dialog starts
          checked; at least one stays checked. */}
      {/* THREE EVEN COLUMNS (owner request Dec 18 2026: "Align the card choices
            into 3 even columns"). A fixed 3-column grid replaces the wrapping flex
            row, whose rows were ragged because every name is a different width.
            The NAME ITSELF carries the state: green for an active card, red for a
            deactivated one, with no Active/Inactive wording. */}
      {locList.length > 1 && (
        <div className="mt-1.5 grid grid-cols-3 gap-x-3 gap-y-1.5">
          {locList.map((l) => (
            <label key={l.location_id} className="flex items-start gap-1.5 min-w-0 text-[11px] text-slate-600 dark:text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={selectedIds.has(String(l.location_id))}
                onChange={() => toggleLoc(l.location_id)}
                className="h-3 w-3 mt-0.5 shrink-0 accent-teal-600"
              />
              {/* COLOURED NAME, NO LABEL (owner request Dec 18 2026: "remove the
                  word Inactive and active and make store names green or red for the
                  store/card name labels on the check boxes"). An active card reads
                  green, a deactivated one red, and the word is gone. */}
              <span className={"min-w-0 block truncate leading-tight " + (l.inactive ? 'text-red-600 dark:text-red-400 font-medium' : 'text-emerald-600 dark:text-emerald-400 font-medium')}>
                {l.name || l.location_id}
              </span>
            </label>
          ))}
        </div>
      )}

      {/* Monthly totals chips. STRETCHED ACROSS THE FULL ROW (owner request Dec 18
          2026: "stretch the balance cards across the full row"): five equal
          columns edge to edge. They used to sit under a Day-width spacer so each
          one lined up over its table column; the owner prefers them spanning the
          whole width. Content is centered inside each card. */}
      {(() => { const T = isYear ? yearData.yearTotals : totals; return (
      <div className="mt-2 grid grid-cols-5 gap-1.5 text-[11px]">
        <div className="rounded-md bg-emerald-500/10 border border-emerald-500/30 px-1 py-1.5 text-center">
          <div className="text-slate-500 dark:text-slate-400">CODs collected</div>
          <div className="font-bold tabular-nums text-emerald-700 dark:text-emerald-300">{money(T.amountC)}</div>
        </div>
        <div className="rounded-md bg-teal-500/10 border border-teal-500/30 px-1 py-1.5 text-center">
          <div className="text-slate-500 dark:text-slate-400">Square fees</div>
          <div className="font-bold tabular-nums text-teal-700 dark:text-teal-300">{money(T.feeC)}</div>
        </div>
        <div className="rounded-md bg-violet-500/10 border border-violet-500/30 px-1 py-1.5 text-center">
          <div className="text-slate-500 dark:text-slate-400">Folder fees</div>
          <div className="font-bold tabular-nums text-violet-700 dark:text-violet-300">{money(T.folderC)}</div>
        </div>
        <div className="rounded-md bg-amber-500/10 border border-amber-500/30 px-1 py-1.5 text-center">
          <div className="text-slate-500 dark:text-slate-400">Loan fees</div>
          <div className="font-bold tabular-nums text-amber-700 dark:text-amber-300">{money(T.loanC)}</div>
        </div>
        <div className="rounded-md bg-blue-500/10 border border-blue-500/30 px-1 py-1.5 text-center">
          <div className="text-slate-500 dark:text-slate-400">CODs (swipes)</div>
          <div className="font-bold tabular-nums text-blue-700 dark:text-blue-300">{cnt(T.cods)} ({cnt(T.swipes)})</div>
        </div>
      </div>
      ); })()}

      {/* YEAR VIEW (owner spec Oct 28 2026): month-by-month graph per store
          for the selected year + a month summary table. Same store
          checkboxes and PDF export as the single-month view. */}
      {isYear && (
        <div className="mt-2 flex-1 min-h-0 overflow-y-auto">
          {yearLoading && !yearEntries ? (
            <div className="flex items-center justify-center gap-2 py-4 text-xs text-slate-400">
              <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading ledger…
            </div>
          ) : (
            <>
              {/* metric switcher for the graph */}
              <div className="flex items-center gap-1 flex-wrap mb-1.5">
                {METRICS.map((mt) => (
                  <button
                    key={mt.key}
                    type="button"
                    onClick={() => setYearMetric(mt.key)}
                    className={`text-[11px] px-2 py-0.5 rounded-md border transition-colors ${yearMetric === mt.key ? 'text-white border-transparent' : 'bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-600 text-slate-600 dark:text-slate-300 hover:border-slate-400'}`}
                    style={yearMetric === mt.key ? { backgroundColor: mt.color } : undefined}
                  >
                    {mt.label}
                  </button>
                ))}
                {yearLoading && <Loader2 className="w-3 h-3 animate-spin text-slate-400 ml-1" />}
              </div>
              {/* one grouped bar per month, one colored bar per selected store */}
              <div className="h-56 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={SHORT_MONTHS.map((lbl, i) => {
                      const row = { month: lbl };
                      yearData.perStore.forEach((st) => { row[st.id] = (st.months[i][yearMetric] || 0) / 100; });
                      return row;
                    })}
                    margin={{ top: 6, right: 6, left: 0, bottom: 0 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="#64748b" strokeOpacity={0.25} />
                    <XAxis dataKey="month" tick={{ fontSize: 10, fill: '#94a3b8' }} />
                    <YAxis tick={{ fontSize: 10, fill: '#94a3b8' }} width={46} tickFormatter={(v) => `$${v}`} />
                    <Tooltip
                      formatter={(v, name) => [fmtDollars(v), nameOf(name)]}
                      contentStyle={{ fontSize: 11, borderRadius: 8, background: '#0f172a', border: '1px solid #334155', color: '#e2e8f0' }}
                      labelStyle={{ color: '#e2e8f0' }}
                    />
                    {yearData.perStore.length > 1 && <Legend formatter={(v) => nameOf(v)} wrapperStyle={{ fontSize: 11 }} />}
                    {yearData.perStore.map((st, i) => (
                      <Bar key={st.id} dataKey={st.id} fill={yearData.perStore.length === 1 ? (METRICS.find((m) => m.key === yearMetric)?.color || '#14b8a6') : STORE_COLORS[i % STORE_COLORS.length]} radius={[3, 3, 0, 0]} />
                    ))}
                  </BarChart>
                </ResponsiveContainer>
              </div>

              {/* month summary table (all selected stores combined) */}
              <table className="w-full table-fixed text-xs mt-2">
                <thead>
                  <tr className="text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-700">
                    <th className="text-left font-semibold py-1 pr-2 w-[13%]">Month</th>
                    <th className="text-right font-semibold px-2 w-[16%]">Collected</th>
                    <th className="text-right font-semibold px-2 w-[16%]">Square fees</th>
                    <th className="text-right font-semibold px-2 w-[16%]">Folder fees</th>
                    <th className="text-right font-semibold px-2 w-[16%]">Loan fees</th>
                    <th className="text-right font-semibold pl-2 w-[21%] whitespace-nowrap">CODs</th>
                  </tr>
                </thead>
                <tbody>
                  {yearData.monthsTotal.map((m, i) => {
                    const empty = m.cods === 0;
                    return (
                      <tr key={i} className="border-b border-slate-100 dark:border-slate-800/60">
                        <td className="py-1 pr-2 text-slate-600 dark:text-slate-300 whitespace-nowrap">{SHORT_MONTHS[i]}</td>
                        <td className={`py-1 px-2 text-right tabular-nums ${empty ? 'text-slate-400 dark:text-slate-500' : 'text-emerald-700 dark:text-emerald-300'}`}>{money(m.amountC)}</td>
                        <td className={`py-1 px-2 text-right tabular-nums ${empty ? 'text-slate-400 dark:text-slate-500' : 'text-teal-700 dark:text-teal-300'}`}>{money(m.feeC)}</td>
                        <td className={`py-1 px-2 text-right tabular-nums ${empty ? 'text-slate-400 dark:text-slate-500' : 'text-violet-700 dark:text-violet-300'}`}>{money(m.folderC)}</td>
                        <td className={`py-1 px-2 text-right tabular-nums ${empty ? 'text-slate-400 dark:text-slate-500' : 'text-amber-700 dark:text-amber-300'}`}>{money(m.loanC)}</td>
                        <td className={`py-1 pl-2 text-right tabular-nums whitespace-nowrap ${empty ? 'text-slate-400 dark:text-slate-500' : 'text-slate-500 dark:text-slate-400'}`}>{empty ? '0' : (m.swipes && m.swipes < m.cods ? `${cnt(m.cods)} (${cnt(m.swipes)})` : cnt(m.cods))}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {yearData.yearTotals.cods === 0 && !yearLoading && (
                <div className="text-center text-xs text-slate-400 py-3">No card collections recorded this year.</div>
              )}
            </>
          )}
        </div>
      )}

      {/* Daily rows (single-month view) */}
      {!isYear && (
      <div className="mt-2 flex-1 min-h-0 overflow-y-auto">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-4 text-xs text-slate-400">
            <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading ledger…
          </div>
        ) : (
          <table className="w-full table-fixed text-xs">
            <thead>
              <tr className="text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-700">
                {/* widths match the chips grid above (15fr + 5×17fr) so each
                    card is centered over its column */}
                <th className="text-left font-semibold py-1 pr-2 w-[13%]">Day</th>
                <th className="text-right font-semibold px-2 w-[16%]">Collected</th>
                <th className="text-right font-semibold px-2 w-[16%]">Square fees</th>
                <th className="text-right font-semibold px-2 w-[16%]">Folder fees</th>
                <th className="text-right font-semibold px-2 w-[16%]">Loan fees</th>
                <th className="text-right font-semibold pl-2 w-[21%] whitespace-nowrap">CODs</th>
              </tr>
            </thead>
            <tbody>
              {days.map((d) => {
                const empty = d.cods === 0;
                return (
                  <tr key={d.dayKey} className={`border-b border-slate-100 dark:border-slate-800/60 ${empty ? 'opacity-40' : ''}`}>
                    <td className="py-1 pr-2 tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap">{d.label}</td>
                    <td className="py-1 px-2 text-right tabular-nums text-emerald-700 dark:text-emerald-300">{empty ? '—' : money(d.amountC)}</td>
                    <td className="py-1 px-2 text-right tabular-nums text-teal-700 dark:text-teal-300">
                      {empty ? '—' : money(d.feeC)}
                      {/* mini bar: day fee vs month max */}
                      {!empty && maxFeeC > 0 && (
                        <div className="h-1 mt-0.5 rounded-sm bg-teal-500/60" style={{ width: `${Math.max(6, Math.round((d.feeC / maxFeeC) * 100))}%`, marginLeft: 'auto' }} />
                      )}
                    </td>
                    <td className="py-1 px-2 text-right tabular-nums text-violet-700 dark:text-violet-300">{empty ? '—' : money(d.folderC)}</td>
                    <td className="py-1 px-2 text-right tabular-nums text-amber-700 dark:text-amber-300">{empty ? '—' : money(d.loanC)}</td>
                    <td className="py-1 pl-2 text-right tabular-nums whitespace-nowrap text-slate-500 dark:text-slate-400">
                      {empty ? '—' : (d.swipes && d.swipes < d.cods ? `${cnt(d.cods)} (${cnt(d.swipes)})` : cnt(d.cods))}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {!loading && totals.cods === 0 && (
          <div className="text-center text-xs text-slate-400 py-3">No card collections recorded this month.</div>
        )}
      </div>
      )}
    </div>
  );
}
