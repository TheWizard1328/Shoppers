import React, { useEffect, useMemo, useState } from "react";
import { base44 } from "@/api/base44Client";
import { Card, CardContent } from "@/components/ui/card";

/**
 * SQUARE'S OWN CARD LINES, SAVED PER CARD (owner request Jan 2 2027)
 *
 * "this is the type of line data that Square has for the Activity page on each
 * card. Card Spends, Sales & Transfers. The Sales can also be opened to reveal
 * multiple items with in each sometimes."
 *
 * Card spends and transfers between cards never reach Square's API, so the only
 * record of them is the Activity page of each card. This block prints the lines
 * saved from that page for each store card, newest first, with the running
 * balance Square printed after each one - the number that lets a card be checked
 * line by line instead of trusted as a total.
 *
 * Shadow only. Reads the newest SquareCardItemsSnapshot row per location and
 * writes nothing.
 */
const money = (v) => {
  const n = Number(v) || 0;
  const [i, d] = Math.abs(n).toFixed(2).split(".");
  return `${n < 0 ? "-" : ""}$${i.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${d}`;
};

const KIND_LABEL = {
  card_spend: "Card spend",
  card_refund: "Card refund",
  sale: "Sales",
  transfer_in: "Transfer in",
  transfer_out: "Transfer out",
};

export default function SquareCardActivitySnapshot() {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const all = await base44.entities.SquareCardItemsSnapshot.list("-captured_at", 60);
        if (!cancelled) setRows(Array.isArray(all) ? all : []);
      } catch {
        if (!cancelled) setRows([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // Newest saved row per card wins; older rows are history.
  const byLocation = useMemo(() => {
    const map = new Map();
    for (const row of rows) {
      const key = String(row?.location_id || row?.location_name || "");
      if (!key) continue;
      const prev = map.get(key);
      if (!prev || String(row.captured_at || "") > String(prev.captured_at || "")) map.set(key, row);
    }
    return [...map.values()].sort((a, b) => String(a.location_name || "").localeCompare(String(b.location_name || "")));
  }, [rows]);

  const withLines = byLocation.filter((r) => Array.isArray(r.lines) && r.lines.length);
  if (loading || withLines.length === 0) return null;

  return (
    <Card className="mb-3">
      <CardContent className="py-3">
        <div className="mb-2 flex items-center gap-2">
          <span className="text-[10px] font-bold uppercase tracking-wider rounded bg-slate-700 text-white px-1.5 py-0.5">Square activity</span>
          <span className="text-xs text-slate-500 dark:text-slate-400">Saved from each card's Activity page, newest first</span>
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          {withLines.map((card) => (
            <div key={String(card.location_id || card.location_name)}>
              <div className="flex items-baseline justify-between gap-2 border-b border-slate-200 dark:border-slate-700 pb-1">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">{card.location_name}</span>
                <span className="text-[11px] text-slate-500 dark:text-slate-400">{card.item_count || card.lines.length} lines</span>
              </div>
              <div className="mt-1 space-y-0.5">
                {card.lines.slice(0, 12).map((line, i) => (
                  <div key={line.square_line_key || `${line.line_date}-${i}`} className="flex items-baseline justify-between gap-2 text-[11px]">
                    <span className="truncate text-slate-600 dark:text-slate-300">
                      {line.counterparty || KIND_LABEL[line.line_kind] || line.description || "Line"}
                      <span className="text-slate-400"> · {String(line.line_date || "").slice(5)}</span>
                    </span>
                    <span className="tabular-nums text-slate-700 dark:text-slate-200">
                      {money(line.amount)}
                      {line.running_balance != null && <span className="ml-1 text-slate-400">{money(line.running_balance)}</span>}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
