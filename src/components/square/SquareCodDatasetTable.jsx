import React, { useState, useMemo } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { DollarSign, ChevronDown, Search, X } from "lucide-react";
import { hexToRgba } from "@/components/utils/colorGenerator";

// Collect searchable text from all row fields (values only, skip React elements/functions)
const getRowSearchText = (row) => {
  if (!row) return "";
  const parts = [];
  for (const value of Object.values(row)) {
    if (value == null) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      parts.push(String(value));
    } else if (Array.isArray(value)) {
      value.forEach((v) => {
        if (v != null && (typeof v === "string" || typeof v === "number")) parts.push(String(v));
      });
    } else if (typeof value === "object" && !React.isValidElement(value)) {
      try { parts.push(JSON.stringify(value)); } catch (_) {/* ignore circular */}
    }
  }
  return parts.join(" ").toLowerCase();
};

const formatAmount = (value) => {
  const amount = Number(value || 0);
  return `$${amount.toFixed(2)}`;
};

const formatDate = (value) => {
  if (!value) return "N/A";
  const normalized = String(value).includes("T") ? new Date(value) : new Date(`${value}T00:00:00`);
  if (Number.isNaN(normalized.getTime())) return "N/A";
  return normalized.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
};

const getRowKey = (row, index) => [
row.id,
row.catalogId,
row.locationId,
row.deliveryDate,
row.collectionDate,
row.itemName,
index].
filter(Boolean).join("|");

const isRowCollected = (row) => {
  const cls = row.actions?.props?.className || '';
  // "Collected" buttons have bg-emerald-100 (light) or bg-emerald-900/40 (dark) — never bg-white dark:bg-slate-900.
  // "Collect" (pending) buttons use bg-white dark:bg-slate-900, so we check for bg-white dark:bg-slate-900 to exclude them.
  if (cls.includes('bg-white') || cls.includes('dark:bg-slate-900')) return false;
  return cls.includes('bg-emerald-100') || cls.includes('bg-emerald-900');
};

// ── TENDER BADGE (owner spec Nov 10 2026) ───────────────────────────────
// The badge that rides under the amount on the Deliveries tab now names the
// tender by colour: Debit & Credit green, Cheque orange, Cash red, Refunded
// rose. Tapping a Cash badge, or the badge on a failed delivery, opens a tiny
// Debit / Credit / Refunded menu. The badge keeps its exact padding, radius and
// font size in every state, so switching the tender never changes its size or
// shape — only its colour.
const tenderTokensOf = (row) => String(row?.collectionType || '').
split(',').
map((t) => t.trim()).
filter(Boolean);

const tenderColorCls = (tender) => {
  const k = String(tender || '').toLowerCase();
  if (k.includes('cash')) return 'border-red-300 dark:border-red-700 bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300';
  if (k.includes('cheq') || k.includes('check')) return 'border-orange-300 dark:border-orange-700 bg-orange-100 dark:bg-orange-900/30 text-orange-700 dark:text-orange-300';
  if (k.includes('debit') || k.includes('credit')) return 'border-emerald-300 dark:border-emerald-700 bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300';
  // OWNER RULE (Dec 18 2026): 'Refunding' (requested, not yet refunded) is
  // ORANGE; only a completed refund stays rose.
  if (k.includes('refunding')) return 'border-orange-300 dark:border-orange-700 bg-orange-100 dark:bg-orange-900/30 text-orange-700 dark:text-orange-300';
  if (k.includes('refund')) return 'border-rose-300 dark:border-rose-700 bg-rose-100 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300';
  return 'border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300';
};

const isFailedDeliveryRow = (row) => String(row?.rawDelivery?.status || row?.status || '').toLowerCase() === 'failed';

const TenderBadge = ({ row, onTenderChange }) => {
  const [menu, setMenu] = useState(null);
  const tokens = tenderTokensOf(row);
  if (!tokens.length) return null;
  const failed = isFailedDeliveryRow(row);
  const cashLike = tokens.some((t) => t.toLowerCase().includes('cash'));
  const clickable = !!onTenderChange && !!row?.id && (cashLike || failed);
  const label = tokens.join(', ');
  const cls = `inline-flex mt-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${tenderColorCls(tokens[0])}${clickable ? ' cursor-pointer' : ''}`;

  const open = (e) => {
    if (!clickable) return;
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom > 160;
    setMenu({ x: rect.left, y: below ? rect.bottom + 6 : rect.top, anchorBottom: !below });
  };

  const pick = async (type) => {
    setMenu(null);
    try {
      await onTenderChange(row, type);
    } catch (err) {
      console.error('tender change failed:', err);
    }
  };

  return (
    <>
      <span
        onClick={open}
        title={clickable ? 'Tap to change this tender (Debit / Credit / Refunded)' : undefined}
        className={cls}>
        {label}
      </span>
      {menu &&
        <>
          <div className="fixed inset-0 z-40" onClick={(e) => { e.stopPropagation(); setMenu(null); }} />
          <div
            className="fixed z-50 w-32 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-2 space-y-1"
            style={{
              left: Math.max(8, Math.min(menu.x, window.innerWidth - 140)),
              top: menu.anchorBottom ? undefined : menu.y,
              bottom: menu.anchorBottom ? Math.max(8, window.innerHeight - menu.y + 6) : undefined,
            }}
            onClick={(e) => e.stopPropagation()}>
            <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 text-center">Set tender</div>
            {['Debit', 'Credit', 'Refunded'].map((type) =>
              <button
                key={type}
                type="button"
                onClick={() => pick(type)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 py-1.5 text-[12px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800">
                {type}
              </button>
            )}
          </div>
        </>
      }
    </>
  );
};

const DesktopRow = ({ row, index, onRowClick, showLocationColumn, showCatalogColumn, dimmed, onTenderChange }) => {
  const driverColor = row.driverColor || null;
  const rowStyle = driverColor ? { borderLeft: `3px solid ${driverColor}`, background: hexToRgba(driverColor, 0.03) } : {};
  return (
    <tr
      key={getRowKey(row, index)}
      onClick={onRowClick ? () => onRowClick(row) : undefined}
      style={rowStyle}
      className={`transition-colors border-b border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800/50${dimmed ? ' opacity-60' : ''}`}>
      <td className="p-3 min-w-[180px]">
        <div className="font-medium text-sm text-slate-900 dark:text-slate-50 whitespace-nowrap">{row.itemName || 'N/A'}</div>
        <div className="text-xs mt-1 text-slate-500 dark:text-slate-400">{formatDate(row.collectionDate || row.deliveryDate)}</div>
      </td>
      <td className="p-3 whitespace-nowrap">
        <div className="text-sm font-semibold text-emerald-600 dark:text-emerald-400">{formatAmount(row.amount)}</div>
        <div onClick={(e) => e.stopPropagation()}>
          <TenderBadge row={row} onTenderChange={onTenderChange} />
        </div>
      </td>
      <td className="p-3 whitespace-nowrap">
        <div className="text-sm text-slate-900 dark:text-slate-50">{row.storeName || 'Unknown'}</div>
      </td>
      {showLocationColumn &&
        <td className="p-3">
          <div className="text-xs font-mono text-slate-600 dark:text-slate-400 whitespace-nowrap">
            {row.locationId || '--'}
          </div>
        </td>
      }
      <td className="p-3">
        <div className="text-xs font-mono text-slate-600 dark:text-slate-400 whitespace-nowrap">
          {row.catalogId || '--'}
        </div>
      </td>
      <td className="p-3">
        <div className="text-xs font-mono text-slate-600 dark:text-slate-400 whitespace-nowrap">
          {row.transactionId ? (row.transactionId.includes(':') ? row.transactionId.split(':')[0] : row.transactionId) : '--'}
        </div>
      </td>
      <td className="p-3">
        <div className="space-y-1">
          <div className="flex justify-start [&>button]:w-24 [&>div>button]:w-24" onClick={(e) => e.stopPropagation()}>
            {row.actions || <span className="text-slate-400 dark:text-slate-400">—</span>}
          </div>
          {row.notes &&
            <div className="text-xs text-slate-500 dark:text-slate-400 whitespace-pre-wrap text-right">{row.notes}</div>
          }
        </div>
      </td>
    </tr>
  );
};


const SectionDivider = ({ label, colSpan }) =>
<tr>
    <td colSpan={colSpan} className="px-3 py-2 bg-slate-50 dark:bg-slate-800/60 border-y border-slate-200 dark:border-slate-700">
      <div className="flex items-center gap-2 text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
        <div className="flex-1 h-px bg-slate-300 dark:bg-slate-600" />
        <span>{label}</span>
        <div className="flex-1 h-px bg-slate-300 dark:bg-slate-600" />
      </div>
    </td>
  </tr>;


const MobileCard = ({ row, index, onRowClick, showLocationColumn, showCatalogColumn, dimmed, onTenderChange }) => {
  const [expanded, setExpanded] = useState(false);
  const actionClassName = row.actions?.props?.className || '';
  const isCollected = actionClassName.includes('emerald');
  // Only a genuine note survives here; the COD description and delivery id are gone.
  const keepSubtext = row.subtext && !/^COD for |Delivery [0-9a-zA-Z]{6,}/i.test(String(row.subtext)) ? row.subtext : null;

  const handleClick = () => {
    if (onRowClick) onRowClick(row);
    else setExpanded((prev) => !prev);
  };

  const driverColor = row.driverColor || null;
  const cardBorderStyle = driverColor ? { borderLeftColor: driverColor, borderLeftWidth: 3, background: hexToRgba(driverColor, 0.03) } : {};
  return (
    <div
      key={row.id || `${row.itemName}-${index}`}
      style={cardBorderStyle}
      className={`rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-sm overflow-hidden${dimmed ? ' opacity-60' : ''}`}>
      {/* Collapsed summary row — always visible */}
      <div
        onClick={handleClick}
        role="button"
        className="flex items-center gap-3 px-4 py-3 cursor-pointer select-none">
        {/* OWNER SPEC (Nov 9 2026) mobile layout: line 1 = catalog item name,
            line 2 = date and COD amount, buttons stay on the right. */}
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-[14px] leading-5 text-slate-900 dark:text-slate-50 truncate">{row.itemName || 'N/A'}</p>
          <p className="text-xs mt-0.5 text-slate-500 dark:text-slate-400 truncate">
            {formatDate(row.collectionDate || row.deliveryDate)}
            <span className="mx-1 text-slate-300 dark:text-slate-600">·</span>
            <span className="font-semibold text-emerald-600 dark:text-emerald-400">{formatAmount(row.amount)}</span>
            <span className="ml-1 align-middle" onClick={(e) => e.stopPropagation()}>
              <TenderBadge row={row} onTenderChange={onTenderChange} />
            </span>
          </p>
        </div>
        {row.actions
          ? <div className="shrink-0" onClick={(e) => e.stopPropagation()}>{row.actions || null}</div>
          : isCollected
            ? <span className="shrink-0 rounded-full bg-emerald-100 dark:bg-emerald-900/30 border border-emerald-300 dark:border-emerald-700 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">Collected</span>
            : <span className="shrink-0 rounded-full bg-amber-100 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-700 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">Pending</span>
        }
        <ChevronDown className={`shrink-0 w-4 h-4 text-slate-400 dark:text-slate-400 transition-transform duration-200${expanded ? 'rotate-180' : ''}`} />
      </div>

      {/* Expanded detail section */}
      {expanded && (
        <div className="border-t border-slate-100 dark:border-slate-700/70 p-4 space-y-3">
          {/* OWNER SPEC (Nov 9 2026): patient name rides on the store line, far
              right. The old "COD for <name> | Delivery <id>" subtext is removed. */}
          <div className="rounded-xl px-3 py-2" style={{ background: 'var(--bg-slate-100, rgba(148,163,184,0.15))' }}>
            <div className="flex items-baseline justify-between gap-3">
              <div className="text-[11px] uppercase tracking-wide text-soft shrink-0">Store</div>
              {row.patientName && <div className="text-sm font-medium truncate text-right text-body">{row.patientName}</div>}
            </div>
            <div className="mt-1 flex items-baseline justify-between gap-3">
              <div className="text-sm font-medium truncate text-body">{row.storeName || 'Unknown'}</div>
            </div>
            {keepSubtext && <div className="mt-0.5 text-xs truncate text-soft">{keepSubtext}</div>}
          </div>
          {/* OWNER SPEC (Nov 9 2026): each ID badge is one row — label left,
              the ID right-justified on that same row. */}
          {showLocationColumn &&
            <div className="rounded-xl px-3 py-2 flex items-baseline justify-between gap-3" style={{ background: 'var(--bg-slate-100, rgba(148,163,184,0.15))' }}>
              <div className="text-[11px] uppercase tracking-wide text-soft shrink-0">Square Location ID</div>
              <div className="text-xs font-mono text-body-2 text-right truncate">{row.locationId || '--'}</div>
            </div>
          }
          <div className="rounded-xl px-3 py-2 flex items-baseline justify-between gap-3" style={{ background: 'var(--bg-slate-100, rgba(148,163,184,0.15))' }}>
            <div className="text-[11px] uppercase tracking-wide text-soft shrink-0">Catalog ID</div>
            <div className="text-xs font-mono text-body-2 text-right truncate">{row.catalogId || '--'}</div>
          </div>
          <div className="rounded-xl px-3 py-2 flex items-baseline justify-between gap-3" style={{ background: 'var(--bg-slate-100, rgba(148,163,184,0.15))' }}>
            <div className="text-[11px] uppercase tracking-wide text-soft shrink-0">Transaction ID</div>
            <div className="text-xs font-mono text-body-2 text-right truncate">{row.transactionId ? (row.transactionId.includes(':') ? row.transactionId.split(':')[0] : row.transactionId) : '--'}</div>
          </div>
          {row.notes &&
            <div className="rounded-xl bg-amber-50 dark:bg-amber-950 dark:bg-amber-900/10 px-3 py-2 text-xs text-slate-700 dark:text-slate-300 whitespace-pre-wrap">
              {row.notes}
            </div>
          }
        </div>
      )}
    </div>
  );
};


export default function SquareCodDatasetTable({
  title,
  rows,
  isLoading,
  emptyTitle,
  emptyDescription,
  showLocationColumn,
  navHeight,
  onRowClick,
  groupByCollected,
  showCatalogColumn,
  headerActions,
  headerStatus,
  newCatalogRows,
  archivedRows,
  onTenderChange
}) {
  const [searchTerm, setSearchTerm] = useState("");
  const term = searchTerm.trim().toLowerCase();

  const matchesSearch = (row) => {
    if (!term) return true;
    return getRowSearchText(row).includes(term);
  };

  // Apply search filter across all row fields before dedup/grouping.
  const filteredRows = useMemo(() => (rows || []).filter(matchesSearch), [rows, term]);
  const filteredNewCatalogRows = useMemo(() => (newCatalogRows || []).filter(matchesSearch), [newCatalogRows, term]);
  const filteredArchivedRows = useMemo(() => (archivedRows || []).filter(matchesSearch), [archivedRows, term]);

  // Deduplicate newCatalogRows against the main rows (Not Collected + Collected) so the
  // same delivery never appears in both "New Catalog Items" and "Not Collected".
  // Match by: delivery ID (most reliable), then by itemName+amount as a fallback.
  const mainRowDeliveryIds = new Set((filteredRows || []).map((r) => r.rawDelivery?.id || r.id).filter(Boolean));
  const mainRowSignatures = new Set(
    (filteredRows || []).map((r) => `${String(r.itemName || '').toLowerCase().trim()}::${Number(r.amount || 0).toFixed(2)}`)
  );
  const dedupedNewCatalogRows = (filteredNewCatalogRows || []).filter((r) => {
    const deliveryId = r.rawDelivery?.id || r.id;
    if (deliveryId && mainRowDeliveryIds.has(deliveryId)) return false;
    const sig = `${String(r.itemName || '').toLowerCase().trim()}::${Number(r.amount || 0).toFixed(2)}`;
    if (mainRowSignatures.has(sig)) return false;
    return true;
  });

  const notCollected = groupByCollected ? filteredRows.filter((r) => !isRowCollected(r)) : filteredRows;
  const collected = groupByCollected ? filteredRows.filter((r) => isRowCollected(r)) : [];
  const hasNewCatalogRows = dedupedNewCatalogRows.length > 0;
  const hasArchivedRows = filteredArchivedRows.length > 0;
  const colSpan = showLocationColumn ? 7 : 6;

  return (
    <Card className="bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 flex flex-col md:flex-1 md:min-h-0">
      <CardHeader className="sticky top-0 z-10 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-700 flex-shrink-0 py-3">
        {/*
          Mobile (flex-col):
            Row 1: Title + Update Catalog (same row, justify-between)
            Row 2: Sync status badge (full width)
            Row 3: Search field (full width)
          Desktop (md:flex-row, md:contents on the row-1 wrapper):
            Title | Search | SyncStatus | UpdateCatalog(ml-auto)  — single row
        */}
        <div className="flex flex-col md:flex-row md:items-center md:flex-wrap gap-2 md:gap-3">
          {/* Mobile Row 1: Title + Update Catalog. Desktop: contents → children flow into parent. */}
          <div className="flex items-center justify-between gap-2 md:contents">
            <CardTitle className="text-base md:text-lg text-slate-900 dark:text-slate-50 shrink-0 md:order-1">{title}</CardTitle>
            {headerActions && <div className="flex items-center gap-2 shrink-0 md:order-4 md:ml-auto">{headerActions}</div>}
          </div>
          {/* Mobile Row 2 / Desktop after search: Sync status badge */}
          {headerStatus && <div className="flex items-center gap-2 shrink-0 md:order-3">{headerStatus}</div>}
          {/* Mobile Row 3 / Desktop after title: Search field */}
          <div className="relative w-full md:flex-1 md:min-w-[140px] md:max-w-[280px] md:order-2">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 dark:text-slate-400 pointer-events-none" />
            <Input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search all fields..."
              className="pl-9 pr-9 h-8 text-sm"
            />
            {searchTerm && (
              <button
                type="button"
                onClick={() => setSearchTerm("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:text-slate-400 dark:hover:text-slate-300 dark:hover:text-slate-200 transition-colors"
                aria-label="Clear search"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent className="p-0 overflow-hidden flex flex-col md:flex-1 md:min-h-0">
        {isLoading ?
        <div className="flex items-center justify-center py-12 px-6">
            <div className="animate-spin w-8 h-8 border-4 rounded-full" style={{ borderColor: 'var(--border-emerald-500)', borderTopColor: 'transparent' }} />
          </div> :
        rows.length === 0 && dedupedNewCatalogRows.length === 0 ?
        <div className="text-center py-12 px-6 text-slate-500 dark:text-slate-400">
            <DollarSign className="w-10 md:w-12 h-10 md:h-12 mx-auto mb-4 opacity-50" />
            <p className="text-sm md:text-base">{emptyTitle}</p>
            {emptyDescription && <p className="text-xs md:text-sm mt-1">{emptyDescription}</p>}
          </div> :
        filteredRows.length === 0 && filteredNewCatalogRows.length === 0 ?
        <div className="text-center py-12 px-6 text-slate-500 dark:text-slate-400">
            <Search className="w-10 md:w-12 h-10 md:h-12 mx-auto mb-4 opacity-50" />
            <p className="text-sm md:text-base">No matches for "{searchTerm}"</p>
            <button type="button" onClick={() => setSearchTerm("")} className="text-xs md:text-sm mt-1 text-emerald-600 dark:text-emerald-400 hover:underline">Clear search</button>
          </div> :
        <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
            {/* Desktop */}
            <div className="hidden md:flex flex-col flex-1 min-h-0 overflow-hidden">
              <div className="min-h-0 flex-1 overflow-y-auto overflow-x-auto" style={{ paddingBottom: navHeight ? navHeight + 8 : 8 }}>
                <table className="w-full table-auto">
                  <thead className="sticky top-0 z-10 bg-white dark:bg-slate-900">
                    <tr className="border-b text-left text-sm text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700">
                      <th className="p-3 whitespace-nowrap">Item Name</th>
                      <th className="p-3 whitespace-nowrap">Amount</th>
                      <th className="p-3 whitespace-nowrap">Store</th>
                      {showLocationColumn && <th className="p-3 whitespace-nowrap">Square Location ID</th>}
                      <th className="p-3 whitespace-nowrap">Catalog ID</th>
                      <th className="p-3 whitespace-nowrap">Transaction ID</th>
                      <th className="p-3 whitespace-nowrap">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {hasNewCatalogRows &&
                  <SectionDivider label={`New Catalog Items (${dedupedNewCatalogRows.length})`} colSpan={colSpan} />
                  }
                    {hasNewCatalogRows && dedupedNewCatalogRows.map((row, index) =>
                  <DesktopRow key={getRowKey(row, index)} row={row} index={index} onRowClick={onRowClick} showLocationColumn={showLocationColumn} showCatalogColumn={showCatalogColumn} onTenderChange={onTenderChange} />
                  )}
                    {groupByCollected && notCollected.length > 0 &&
                  <SectionDivider label={`Not Collected (${notCollected.length})`} colSpan={colSpan} />
                  }
                    {notCollected.map((row, index) =>
                  <DesktopRow key={getRowKey(row, index)} row={row} index={index} onRowClick={onRowClick} showLocationColumn={showLocationColumn} showCatalogColumn={showCatalogColumn} onTenderChange={onTenderChange} />
                  )}
                    {groupByCollected && collected.length > 0 &&
                  <SectionDivider label={`Collected (${collected.length})`} colSpan={colSpan} />
                  }
                    {collected.map((row, index) =>
                  <DesktopRow key={getRowKey(row, notCollected.length + index)} row={row} index={notCollected.length + index} onRowClick={onRowClick} showLocationColumn={showLocationColumn} showCatalogColumn={showCatalogColumn} dimmed onTenderChange={onTenderChange} />
                  )}
                    {hasArchivedRows &&
                  <SectionDivider label={`Archived (${filteredArchivedRows.length})`} colSpan={colSpan} />
                  }
                    {hasArchivedRows && filteredArchivedRows.map((row, index) =>
                  <DesktopRow key={getRowKey(row, `archived-${index}`)} row={row} index={index} onRowClick={onRowClick} showLocationColumn={showLocationColumn} showCatalogColumn={showCatalogColumn} dimmed onTenderChange={onTenderChange} />
                  )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Mobile */}
            <div className="md:hidden overflow-y-auto flex-1 min-h-0 space-y-3 p-4" style={{ paddingBottom: navHeight ? navHeight + 8 : 8 }}>
              {hasNewCatalogRows &&
            <div className="flex items-center gap-2 text-xs font-semibold text-blue-500 dark:text-blue-400 uppercase tracking-wider py-1">
                  <div className="flex-1 h-px bg-blue-300 dark:bg-blue-600" />
                  <span>New Catalog Items ({dedupedNewCatalogRows.length})</span>
                  <div className="flex-1 h-px bg-blue-300 dark:bg-blue-600" />
                </div>
            }
              {hasNewCatalogRows && dedupedNewCatalogRows.map((row, index) =>
            <MobileCard onTenderChange={onTenderChange} key={row.id || `${row.itemName}-new-${index}`} row={row} index={index} onRowClick={onRowClick} showLocationColumn={showLocationColumn} showCatalogColumn={showCatalogColumn} />
            )}
              {groupByCollected && notCollected.length > 0 &&
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider py-1">
                  <div className="flex-1 h-px bg-slate-300 dark:bg-slate-600" />
                  <span>Not Collected ({notCollected.length})</span>
                  <div className="flex-1 h-px bg-slate-300 dark:bg-slate-600" />
                </div>
            }
              {notCollected.map((row, index) =>
            <MobileCard onTenderChange={onTenderChange} key={row.id || `${row.itemName}-${index}`} row={row} index={index} onRowClick={onRowClick} showLocationColumn={showLocationColumn} showCatalogColumn={showCatalogColumn} />
            )}
              {groupByCollected && collected.length > 0 &&
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider py-1 mt-2">
                  <div className="flex-1 h-px bg-slate-300 dark:bg-slate-600" />
                  <span>Collected ({collected.length})</span>
                  <div className="flex-1 h-px bg-slate-300 dark:bg-slate-600" />
                </div>
            }
              {collected.map((row, index) =>
            <MobileCard onTenderChange={onTenderChange} key={row.id || `${row.itemName}-${notCollected.length + index}`} row={row} index={notCollected.length + index} onRowClick={onRowClick} showLocationColumn={showLocationColumn} showCatalogColumn={showCatalogColumn} dimmed />
            )}
              {hasArchivedRows &&
            <div className="flex items-center gap-2 text-xs font-semibold text-blue-500 dark:text-blue-400 uppercase tracking-wider py-1">
                  <div className="flex-1 h-px bg-blue-300 dark:bg-blue-600" />
                  <span>Archived ({filteredArchivedRows.length})</span>
                  <div className="flex-1 h-px bg-blue-300 dark:bg-blue-600" />
                </div>
            }
              {hasArchivedRows && filteredArchivedRows.map((row, index) =>
            <MobileCard onTenderChange={onTenderChange} key={row.id || `${row.itemName}-archived-${index}`} row={row} index={index} onRowClick={onRowClick} showLocationColumn={showLocationColumn} showCatalogColumn={showCatalogColumn} dimmed />
            )}
            </div>
          </div>
        }
      </CardContent>
    </Card>);

}