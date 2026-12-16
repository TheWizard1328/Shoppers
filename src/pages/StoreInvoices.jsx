import React, { useState, useEffect, useMemo } from 'react';
import { base44 } from '@/api/base44Client';
import { useCompanyStoreScope, filterRowsByCompany } from '@/components/utils/companyScope';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import { FileText, RefreshCw, Loader2, CheckCircle2, Send, Trash2, X, AlertTriangle } from 'lucide-react';
import { format } from 'date-fns';

/**
 * Date-only fields ('YYYY-MM-DD') must never be read through `new Date(str)`:
 * that parses them as UTC midnight, so every date west of Greenwich renders one
 * day early (an invoice covering Dec 1 - Dec 31 showed "Nov 30 - Dec 30").
 * This builds the date in local time from its parts instead.
 */
const parseDateOnly = (value) => {
  if (!value) return null;
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
};
const formatDateOnly = (value, pattern = 'MMM d, yyyy') => {
  const date = parseDateOnly(value);
  return date ? format(date, pattern) : '—';
};

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

/** Tabs styled like the yellow Draft / Approved / Sent row. */
function FilterTabs({ value, onChange, options }) {
  if (!options || options.length <= 1) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {options.map((option) => {
        const active = String(value) === String(option.value);
        return (
          <button
            key={String(option.value)}
            type="button"
            onClick={() => onChange(option.value)}
            className={`px-3 h-8 rounded-md text-xs font-semibold transition-colors border ${
              active
                ? 'bg-amber-400 border-amber-500 text-slate-900 shadow-sm'
                : 'bg-amber-50 dark:bg-slate-800 border-amber-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-amber-100 dark:hover:bg-slate-700'
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export default function StoreInvoices() {
  const [selectedYear, setSelectedYear] = useState(new Date().getFullYear().toString());
  const [selectedMonth, setSelectedMonth] = useState(String(new Date().getMonth() + 1).padStart(2, '0'));
  const [allInvoices, setAllInvoices] = useState([]);
  // COMPANY SCOPE (owner directive Dec 15 2026): a company-assigned user only ever
  // sees their own company's invoices. Gated at RENDER, not at load: this page's
  // mount effect can run before UserProvider registers the user's company, which
  // would have loaded the unscoped set.
  const { companyIds: activeCompanyIds } = useCompanyStoreScope();
  const scopedInvoices = useMemo(
    () => filterRowsByCompany(allInvoices, activeCompanyIds),
    [allInvoices, activeCompanyIds]
  );
  // Invoices follow each store's own sort_order, the same ordering the stats
  // card, store pickers and route lists use.
  const [storeSortMap, setStoreSortMap] = useState(new Map());
  const [isLoading, setIsLoading] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [expandedInvoice, setExpandedInvoice] = useState(null);
  const [approvalNotes, setApprovalNotes] = useState('');
  // Draft deletion: only draft invoices are ever deletable, one at a time or in
  // bulk from the selection below.
  const [selectedDraftIds, setSelectedDraftIds] = useState([]);
  const [isDeleting, setIsDeleting] = useState(false);
  // No browser dialogs anywhere on this page: confirmations are an in-app
  // dialog and results are an inline banner that clears itself.
  const [confirmState, setConfirmState] = useState(null);
  const [notice, setNotice] = useState(null);
  // Browsing filters (year / month / company), separate from the generate period.
  const [yearFilter, setYearFilter] = useState('all');
  const [monthFilter, setMonthFilter] = useState('all');
  const [companyFilter, setCompanyFilter] = useState('all');

  const showNotice = (type, text) => setNotice({ type, text });
  const askConfirm = (options) => setConfirmState(options);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(null), 8000);
    return () => clearTimeout(timer);
  }, [notice]);

  const availableYears = Array.from({ length: 4 }, (_, i) =>
    (new Date().getFullYear() - i).toString()
  );

  const months = Array.from({ length: 12 }, (_, i) => ({
    value: String(i + 1).padStart(2, '0'),
    label: format(new Date(2024, i, 1), 'MMMM')
  }));

  // Load EVERY invoice once; the year / month / company tabs filter in place, so
  // switching a tab is instant and never refetches.
  const loadInvoices = async () => {
    setIsLoading(true);
    try {
      const [results, stores] = await Promise.all([
        base44.entities.Invoice.list('-billing_year', 1000),
        base44.entities.Store.list('sort_order', 500).catch(() => [])
      ]);
      setAllInvoices(Array.isArray(results) ? results : []);
      const orders = new Map();
      (Array.isArray(stores) ? stores : []).forEach((store) => {
        if (store?.id) orders.set(store.id, store.sort_order ?? Infinity);
      });
      setStoreSortMap(orders);
    } catch (error) {
      console.error('Error loading invoices:', error);
      setAllInvoices([]);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    loadInvoices();
  }, []);

  // A selection only ever applies to the drafts currently on screen, so changing
  // a folder never leaves hidden invoices queued for deletion.
  useEffect(() => {
    setSelectedDraftIds([]);
  }, [yearFilter, monthFilter, companyFilter]);

  // Generate invoices for the period
  const runGenerateInvoices = async () => {
    setIsGenerating(true);
    try {
      const response = await base44.functions.invoke('generateStoreInvoices', {
        year: parseInt(selectedYear),
        month: parseInt(selectedMonth),
        // The selected company folder scopes the run to that company's stores.
        company_id: companyFilter !== 'all' ? companyFilter : undefined,
        // Regenerating a month whose invoices are all still drafts replaces
        // them, so a store missing from an earlier run gets picked up. Approved
        // or sent invoices are never touched and the run refuses instead.
        replace_drafts: true
      });

      const data = response?.data || response;

      if (data.error) {
        if (data.error.includes('already exist')) {
          showNotice('warning', `Invoices for this period are already approved or sent (${data.existingCount}), so they cannot be regenerated.`);
        } else {
          showNotice('error', data.error);
        }
      } else {
        const created = data.invoices?.length || 0;
        showNotice('success', `${created} invoice${created === 1 ? '' : 's'} generated.`);
        await loadInvoices();
        setYearFilter(selectedYear);
        setMonthFilter(String(parseInt(selectedMonth)));
      }
    } catch (error) {
      showNotice('error', 'Error generating invoices: ' + error.message);
    } finally {
      setIsGenerating(false);
    }
  };

  const handleGenerateInvoices = () => {
    const period = format(new Date(parseInt(selectedYear), parseInt(selectedMonth) - 1, 1), 'MMMM yyyy');
    const company = companyFilter !== 'all'
      ? (companyOptions.find((option) => String(option.value) === String(companyFilter))?.label || 'this company')
      : 'every company';
    askConfirm({
      title: 'Generate invoices',
      message: `Create one invoice for every active store of ${company} for ${period}? Any drafts already in that month are replaced.`,
      confirmLabel: 'Generate',
      onConfirm: runGenerateInvoices
    });
  };

  // Approve invoice
  const handleApproveInvoice = async (invoiceId) => {
    try {
      const now = new Date();
      await base44.entities.Invoice.update(invoiceId, {
        status: 'approved',
        approved_at: now.toISOString(),
        notes: approvalNotes
      });
      setApprovalNotes('');
      setExpandedInvoice(null);
      loadInvoices();
      showNotice('success', 'Invoice approved.');
    } catch (error) {
      showNotice('error', 'Error approving invoice: ' + error.message);
    }
  };

  // Send invoice
  const handleSendInvoice = async (invoiceId) => {
    try {
      const now = new Date();
      await base44.entities.Invoice.update(invoiceId, {
        status: 'sent',
        sent_at: now.toISOString()
      });
      loadInvoices();
      showNotice('success', 'Invoice marked as sent.');
    } catch (error) {
      showNotice('error', 'Error sending invoice: ' + error.message);
    }
  };

  // Reject invoice
  const handleRejectInvoice = async (invoiceId) => {
    try {
      await base44.entities.Invoice.update(invoiceId, {
        status: 'draft',
        approved_at: null,
        approved_by: null
      });
      loadInvoices();
      showNotice('info', 'Invoice returned to draft.');
    } catch (error) {
      showNotice('error', 'Error rejecting invoice: ' + error.message);
    }
  };

  // ── DRAFT DELETION ─────────────────────────────────────────────────────────
  // Base44's delete moves a record to the entity's trash, so a mis-click is
  // recoverable from Recently deleted in the dashboard.
  const runDeleteDrafts = async (drafts) => {
    setIsDeleting(true);
    const results = await Promise.allSettled(drafts.map((inv) => base44.entities.Invoice.delete(inv.id)));
    const failed = results.filter((r) => r.status === 'rejected');
    setIsDeleting(false);
    setSelectedDraftIds([]);
    setExpandedInvoice(null);
    await loadInvoices();
    if (failed.length > 0) {
      showNotice('error', `${drafts.length - failed.length} deleted, ${failed.length} failed: ${failed[0].reason?.message || 'unknown error'}`);
    } else {
      showNotice('success', `${drafts.length} draft invoice${drafts.length === 1 ? '' : 's'} deleted.`);
    }
  };

  const deleteDrafts = (ids) => {
    const drafts = scopedInvoices.filter((inv) => ids.includes(inv.id) && inv.status === 'draft');
    if (drafts.length === 0) {
      showNotice('warning', 'Only draft invoices can be deleted.');
      return;
    }
    askConfirm({
      title: drafts.length === 1 ? 'Delete draft invoice' : 'Delete draft invoices',
      message: drafts.length === 1
        ? `${drafts[0].invoice_number} for ${drafts[0].store_name} will be removed. Drafts can be regenerated for the period afterwards.`
        : `${drafts.length} draft invoices will be removed. Drafts can be regenerated for the period afterwards.`,
      confirmLabel: drafts.length === 1 ? 'Delete' : `Delete ${drafts.length}`,
      tone: 'danger',
      onConfirm: () => runDeleteDrafts(drafts)
    });
  };

  const toggleDraftSelected = (invoiceId) => {
    setSelectedDraftIds((prev) => prev.includes(invoiceId)
      ? prev.filter((id) => id !== invoiceId)
      : [...prev, invoiceId]);
  };

  const statusColors = {
    draft: 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200',
    pending_approval: 'bg-yellow-100 text-yellow-800',
    approved: 'bg-green-100 text-green-800',
    sent: 'bg-blue-100 text-blue-800',
    paid: 'bg-emerald-100 text-emerald-800',
    overdue: 'bg-red-100 text-red-800'
  };

  // ── TAB OPTIONS ────────────────────────────────────────────────────────────
  const yearOptions = useMemo(() => {
    const years = [...new Set(scopedInvoices.map((inv) => inv.billing_year).filter(Boolean))]
      .sort((a, b) => b - a)
      .map((year) => ({ value: String(year), label: String(year) }));
    return [{ value: 'all', label: 'All Years' }, ...years];
  }, [scopedInvoices]);

  const monthOptions = useMemo(() => {
    const scoped = yearFilter === 'all'
      ? scopedInvoices
      : scopedInvoices.filter((inv) => String(inv.billing_year) === String(yearFilter));
    const monthsPresent = [...new Set(scoped.map((inv) => inv.billing_month).filter(Boolean))]
      .sort((a, b) => a - b)
      .map((month) => ({ value: String(month), label: MONTH_NAMES[month - 1] || `Month ${month}` }));
    return [{ value: 'all', label: 'All Months' }, ...monthsPresent];
  }, [scopedInvoices, yearFilter]);

  const companyOptions = useMemo(() => {
    const seen = new Map();
    scopedInvoices.forEach((inv) => {
      const name = (inv.company_name || '').trim();
      if (!name) return;
      const key = inv.company_id || name;
      if (!seen.has(key)) seen.set(key, name);
    });
    const list = [...seen.entries()]
      .sort((a, b) => a[1].localeCompare(b[1]))
      .map(([key, name]) => ({ value: String(key), label: name }));
    return [{ value: 'all', label: 'All Companies' }, ...list];
  }, [scopedInvoices]);

  // ── FILTERED SET ───────────────────────────────────────────────────────────
  const invoices = useMemo(() => {
    const filtered = scopedInvoices.filter((inv) => {
      if (yearFilter !== 'all' && String(inv.billing_year) !== String(yearFilter)) return false;
      if (monthFilter !== 'all' && String(inv.billing_month) !== String(monthFilter)) return false;
      if (companyFilter !== 'all') {
        const key = inv.company_id || (inv.company_name || '').trim();
        if (String(key) !== String(companyFilter)) return false;
      }
      return true;
    });

    // Store sort_order first (the app-wide store ordering), then company, then
    // invoice number; a store with no sort_order falls back to its name rather
    // than being dumped at the end in whatever order the query returned.
    return filtered.sort((a, b) => {
      const aOrder = storeSortMap.get(a.store_id);
      const bOrder = storeSortMap.get(b.store_id);
      const aKnown = typeof aOrder === 'number';
      const bKnown = typeof bOrder === 'number';
      if (aKnown && bKnown && aOrder !== bOrder) return aOrder - bOrder;
      if (aKnown !== bKnown) return aKnown ? -1 : 1;
      if (!aKnown && !bKnown) {
        const byStore = String(a.store_name || '').localeCompare(String(b.store_name || ''));
        if (byStore !== 0) return byStore;
      }
      const byCompany = String(a.company_name || '').localeCompare(String(b.company_name || ''));
      if (byCompany !== 0) return byCompany;
      return String(a.invoice_number || '').localeCompare(String(b.invoice_number || ''));
    });
  }, [scopedInvoices, yearFilter, monthFilter, companyFilter, storeSortMap]);

  const draftInvoices = invoices.filter(inv => inv.status === 'draft');
  const pendingInvoices = invoices.filter(inv => inv.status === 'pending_approval');
  const approvedInvoices = invoices.filter(inv => inv.status === 'approved');
  const sentInvoices = invoices.filter(inv => inv.status === 'sent');

  const sumDue = (list) => list.reduce((sum, inv) => sum + (inv.total_amount_due || 0), 0);
  const sumDeliveries = (list) => list.reduce((sum, inv) => sum + (inv.total_billable_deliveries || 0), 0);
  const totalDraft = sumDue(draftInvoices);
  const totalApproved = sumDue(approvedInvoices);
  const totalSent = sumDue(sentInvoices);

  // The list scrolls inside its own box once there are more invoices than fit.
  const scrollBox = 'flex-1 min-h-0 overflow-y-auto pr-1 space-y-3 pb-1';
  const scrollBoxProps = { 'data-invoice-scroller': '1' };

  const emptyState = (label) => (
    <Card>
      <CardContent className="py-8 text-center text-slate-500 dark:text-slate-400">
        No {label} invoices for this selection
      </CardContent>
    </Card>
  );

  return (
    <div className="h-full flex flex-col overflow-y-auto p-4 sm:p-6" style={{ background: 'var(--bg-slate-50)' }}>
      <div className="w-full max-w-6xl mx-auto flex flex-1 min-h-0 flex-col gap-3 sm:gap-4">
        {/* Header */}
        <div className="flex items-center gap-3 shrink-0">
          <FileText className="w-8 h-8 text-slate-700 dark:text-slate-300" />
          <div>
            <h1 className="text-2xl sm:text-3xl font-bold text-body">
              Store Invoices
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Generate, review, and manage store fee invoices
            </p>
          </div>
        </div>

        {/* Inline result banner: replaces the browser alert boxes */}
        {notice && (
          <div
            className={`flex items-start gap-3 rounded-lg border px-4 py-3 text-sm shrink-0 ${
              notice.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-200'
                : notice.type === 'error'
                  ? 'bg-red-50 border-red-200 text-red-800 dark:bg-red-950/40 dark:border-red-800 dark:text-red-200'
                  : notice.type === 'warning'
                    ? 'bg-amber-50 border-amber-200 text-amber-900 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-200'
                    : 'bg-slate-50 border-slate-200 text-slate-700 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-200'
            }`}
          >
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
            <div className="flex-1">{notice.text}</div>
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="opacity-60 hover:opacity-100"
              aria-label="Dismiss"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Period Selection & Actions. The card title is gone on purpose: the
            page header already names the page and the button names the action,
            and the space it used is worth more to the invoice list below. */}
        <Card className="shrink-0">
          <CardContent className="px-4 py-2.5">
            {/* Year, Month and Generate Invoices sit on ONE row at every width. */}
            <div className="flex flex-row gap-2 items-end">
              <div className="w-[84px] shrink-0">
                <label className="text-xs font-medium block mb-1.5">Year</label>
                <Select value={selectedYear} onValueChange={setSelectedYear}>
                  <SelectTrigger className="h-10">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {availableYears.map((year) => (
                      <SelectItem key={year} value={year}>{year}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex-1 min-w-0">
                <label className="text-xs font-medium block mb-1.5">Month</label>
                <Select value={selectedMonth} onValueChange={setSelectedMonth}>
                  <SelectTrigger className="h-10">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {months.map((month) => (
                      <SelectItem key={month.value} value={month.value}>{month.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Button
                onClick={handleGenerateInvoices}
                disabled={isGenerating}
                className="gap-2 shrink-0 h-10 px-3"
              >
                {isGenerating ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span className="hidden sm:inline">Generating...</span>
                  </>
                ) : (
                  <>
                    <RefreshCw className="w-4 h-4" />
                    <span className="hidden sm:inline">Generate Invoices</span>
                    <span className="sm:hidden">Generate</span>
                  </>
                )}
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* Folder-style filters: Year, Month, Company */}
        <Card className="shrink-0">
          <CardContent className="px-4 py-2.5 flex flex-wrap items-center gap-x-6 gap-y-2">
            <div className="flex items-center gap-2">
              <span className="shrink-0 text-[10px] font-bold uppercase tracking-wide text-slate-400">Year</span>
              <FilterTabs value={yearFilter} onChange={(value) => { setYearFilter(value); setMonthFilter('all'); }} options={yearOptions} />
            </div>
            <div className="flex items-center gap-2">
              <span className="shrink-0 text-[10px] font-bold uppercase tracking-wide text-slate-400">Month</span>
              <FilterTabs value={monthFilter} onChange={setMonthFilter} options={monthOptions} />
            </div>
            <div className="flex items-center gap-2">
              <span className="shrink-0 text-[10px] font-bold uppercase tracking-wide text-slate-400">Company</span>
              <FilterTabs value={companyFilter} onChange={setCompanyFilter} options={companyOptions} />
            </div>
          </CardContent>
        </Card>

        {/* Invoices Tabs */}
        {isLoading ? (
          <Card className="flex-1 min-h-0">
            <CardContent className="flex items-center justify-center h-full">
              <Loader2 className="w-6 h-6 animate-spin text-emerald-500 mr-2" />
              <span>Loading invoices...</span>
            </CardContent>
          </Card>
        ) : (
          <Tabs defaultValue="draft" className="w-full flex-1 min-h-[120px] flex flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
              <TabsList className="bg-amber-100/70 dark:bg-slate-800 shrink-0">
                <TabsTrigger value="draft">Draft ({draftInvoices.length})</TabsTrigger>
                <TabsTrigger value="approved">Approved ({approvedInvoices.length})</TabsTrigger>
                <TabsTrigger value="sent">Sent ({sentInvoices.length})</TabsTrigger>
              </TabsList>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
                <span><span className="font-semibold text-slate-700 dark:text-slate-200">Draft</span> ${totalDraft.toFixed(2)} · {sumDeliveries(draftInvoices)} del.</span>
                <span><span className="font-semibold text-slate-700 dark:text-slate-200">Approved</span> ${totalApproved.toFixed(2)} · {sumDeliveries(approvedInvoices) + sumDeliveries(pendingInvoices)} del.</span>
                <span><span className="font-semibold text-slate-700 dark:text-slate-200">Sent</span> ${totalSent.toFixed(2)} · {sumDeliveries(sentInvoices)} del.</span>
              </div>
            </div>

            {/* Draft Invoices */}
            <TabsContent value="draft" className="flex-1 min-h-0 flex flex-col mt-2">
              {draftInvoices.length > 0 && (
                <div className="flex items-center justify-between gap-3 mb-3 px-1">
                  <label className="flex items-center gap-2 text-xs font-semibold text-slate-600 dark:text-slate-300 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      className="w-4 h-4 accent-red-600"
                      checked={draftInvoices.every((inv) => selectedDraftIds.includes(inv.id))}
                      onChange={(event) => setSelectedDraftIds(event.target.checked ? draftInvoices.map((inv) => inv.id) : [])}
                    />
                    Select all drafts ({draftInvoices.length})
                  </label>
                  {selectedDraftIds.length > 0 && (
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={isDeleting}
                      onClick={() => deleteDrafts(selectedDraftIds)}
                      className="gap-1.5 h-8"
                    >
                      {isDeleting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                      Delete {selectedDraftIds.length}
                    </Button>
                  )}
                </div>
              )}
              <div className={scrollBox} {...scrollBoxProps}>
                {draftInvoices.length === 0 ? emptyState('draft') : (
                  draftInvoices.map((invoice) => (
                    <InvoiceCard
                      key={invoice.id}
                      invoice={invoice}
                      isExpanded={expandedInvoice === invoice.id}
                      onToggleExpand={() => setExpandedInvoice(expandedInvoice === invoice.id ? null : invoice.id)}
                      onApprove={() => handleApproveInvoice(invoice.id)}
                      onReject={() => handleRejectInvoice(invoice.id)}
                      onDelete={() => deleteDrafts([invoice.id])}
                      isSelected={selectedDraftIds.includes(invoice.id)}
                      onToggleSelect={() => toggleDraftSelected(invoice.id)}
                      isDeleting={isDeleting}
                      approvalNotes={approvalNotes}
                      setApprovalNotes={setApprovalNotes}
                      statusColors={statusColors}
                    />
                  ))
                )}
              </div>
            </TabsContent>

            {/* Approved Invoices */}
            <TabsContent value="approved" className="flex-1 min-h-0 flex flex-col mt-2">
              <div className={scrollBox} {...scrollBoxProps}>
                {approvedInvoices.length === 0 ? emptyState('approved') : (
                  approvedInvoices.map((invoice) => (
                    <Card key={invoice.id}>
                      <CardContent className="pt-6">
                        <div className="flex items-center justify-between gap-4">
                          <div className="flex-1">
                            <div className="flex items-center gap-3 mb-2">
                              <span className="font-semibold">{invoice.invoice_number}</span>
                              <Badge className={statusColors[invoice.status]}>
                                {invoice.status}
                              </Badge>
                            </div>
                            <div className="text-sm text-slate-600 dark:text-slate-400">{invoice.store_name}</div>
                            <div className="text-sm text-slate-500 dark:text-slate-400">
                              {invoice.total_billable_deliveries} deliveries × ${(invoice.app_fee_per_delivery || 0).toFixed(2)}
                            </div>
                            <DeliveryBreakdown invoice={invoice} compact />
                          </div>
                          <div className="text-right">
                            <div className="text-2xl font-bold">${(invoice.total_amount_due || 0).toFixed(2)}</div>
                            <Button
                              onClick={() => handleSendInvoice(invoice.id)}
                              size="sm"
                              className="mt-2 gap-2"
                            >
                              <Send className="w-4 h-4" />
                              Send
                            </Button>
                          </div>
                        </div>
                      </CardContent>
                    </Card>
                  ))
                )}
              </div>
            </TabsContent>

            {/* Sent Invoices */}
            <TabsContent value="sent" className="flex-1 min-h-0 flex flex-col mt-2">
              <div className={scrollBox} {...scrollBoxProps}>
                {sentInvoices.length === 0 ? emptyState('sent') : (
                  sentInvoices.map((invoice) => (
                    <Card key={invoice.id}>
                      <CardContent className="pt-6">
                        <div className="flex items-center justify-between gap-4">
                          <div className="flex-1">
                            <div className="flex items-center gap-3 mb-2">
                              <span className="font-semibold">{invoice.invoice_number}</span>
                              <Badge className={statusColors[invoice.status]}>
                                {invoice.status}
                              </Badge>
                            </div>
                            <div className="text-sm text-slate-600 dark:text-slate-400">{invoice.store_name}</div>
                            <div className="text-sm text-slate-500 dark:text-slate-400">
                              {invoice.total_billable_deliveries} deliveries · Sent: {formatDateOnly(invoice.sent_at)}
                            </div>
                            <DeliveryBreakdown invoice={invoice} compact />
                          </div>
                          <div className="text-right">
                            <div className="text-2xl font-bold">${(invoice.total_amount_due || 0).toFixed(2)}</div>
                          </div>
                        </div>
                      </CardContent>
                    </Card>
                  ))
                )}
              </div>
            </TabsContent>
          </Tabs>
        )}
      </div>

      {/* In-app confirmation: replaces window.confirm */}
      <Dialog open={!!confirmState} onOpenChange={(open) => { if (!open) setConfirmState(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{confirmState?.title || 'Confirm'}</DialogTitle>
            <DialogDescription>{confirmState?.message}</DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setConfirmState(null)}>Cancel</Button>
            <Button
              variant={confirmState?.tone === 'danger' ? 'destructive' : 'default'}
              onClick={() => {
                const action = confirmState?.onConfirm;
                setConfirmState(null);
                if (action) action();
              }}
            >
              {confirmState?.confirmLabel || 'Continue'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * The delivery counts behind an invoice. The total is always shown; the split
 * (completed, failed, interstore, after-hours) appears when the invoice carries
 * it, and returns are labelled as a subset of failed so nothing double-counts.
 */
function DeliveryBreakdown({ invoice, compact = false }) {
  const completed = invoice.completed_deliveries || 0;
  const failed = invoice.failed_deliveries || 0;
  const interstore = invoice.interstore_deliveries || 0;
  const returns = invoice.return_deliveries || 0;
  const afterHours = invoice.after_hours_deliveries || 0;
  const hasSplit = (completed + failed + interstore + afterHours) > 0;

  if (!hasSplit) {
    return (
      <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
        {invoice.total_billable_deliveries || 0} billable deliveries
      </div>
    );
  }

  const parts = [
    `Completed ${completed}`,
    `Failed ${failed}`,
    `Interstore ${interstore}`,
    `After-hours ${afterHours}`
  ];

  if (compact) {
    return (
      <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
        {parts.join(' · ')}{returns > 0 ? ` · Returns ${returns} (in failed)` : ''}
      </div>
    );
  }

  return (
    <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
      {parts.map((part) => (
        <div key={part} className="text-slate-600 dark:text-slate-300">{part}</div>
      ))}
      {returns > 0 && (
        <div className="col-span-2 text-slate-500 dark:text-slate-400">Returns {returns} (included in failed)</div>
      )}
    </div>
  );
}

// Invoice Card Component for Draft invoices with approval form
function InvoiceCard({
  invoice,
  isExpanded,
  onToggleExpand,
  onApprove,
  onReject,
  onDelete,
  isSelected = false,
  onToggleSelect,
  isDeleting = false,
  approvalNotes,
  setApprovalNotes,
  statusColors
}) {
  const canDelete = invoice.status === 'draft';
  return (
    <Card>
      <CardContent className="pt-6">
        <div
          className="flex items-center justify-between gap-4 cursor-pointer"
          onClick={onToggleExpand}
        >
          <div className="flex-1">
            <div className="flex items-center gap-3 mb-2">
              {onToggleSelect && (
                <input
                  type="checkbox"
                  className="w-4 h-4 accent-red-600"
                  checked={isSelected}
                  onClick={(event) => event.stopPropagation()}
                  onChange={onToggleSelect}
                />
              )}
              <span className="font-semibold">{invoice.invoice_number}</span>
              <Badge className={statusColors[invoice.status]}>
                {invoice.status}
              </Badge>
              {invoice.company_name && (
                <span className="text-[11px] text-slate-500 dark:text-slate-400">{invoice.company_name}</span>
              )}
            </div>
            <div className="text-sm text-slate-600 dark:text-slate-400">{invoice.store_name}</div>
            <div className="text-sm text-slate-500 dark:text-slate-400">
              {invoice.total_billable_deliveries} deliveries × ${(invoice.app_fee_per_delivery || 0).toFixed(2)}
            </div>
            <DeliveryBreakdown invoice={invoice} compact />
          </div>
          <div className="text-right">
            <div className="text-2xl font-bold">${(invoice.total_amount_due || 0).toFixed(2)}</div>
            {canDelete && onDelete && (
              <Button
                variant="ghost"
                size="sm"
                disabled={isDeleting}
                onClick={(event) => { event.stopPropagation(); onDelete(); }}
                className="mt-2 gap-1.5 h-8 text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/40"
                title="Delete this draft invoice"
              >
                <Trash2 className="w-4 h-4" />
                Delete
              </Button>
            )}
          </div>
        </div>

        {isExpanded && (
          <div className="mt-6 pt-6 border-t space-y-4">
            <div className="grid grid-cols-2 gap-4 text-sm">
              <div>
                <span className="text-slate-600 dark:text-slate-400">Subtotal:</span>
                <div className="font-semibold">${(invoice.subtotal || 0).toFixed(2)}</div>
              </div>
              <div>
                <span className="text-slate-600 dark:text-slate-400">Taxes:</span>
                <div className="font-semibold">${(invoice.taxes || 0).toFixed(2)}</div>
              </div>
              <div className="col-span-2">
                <span className="text-slate-600 dark:text-slate-400">Billing Period:</span>
                <div className="font-semibold">
                  {formatDateOnly(invoice.billing_start_date)} - {formatDateOnly(invoice.billing_end_date)}
                </div>
              </div>
              <div className="col-span-2">
                <span className="text-slate-600 dark:text-slate-400">Deliveries billed:</span>
                <div className="font-semibold">{invoice.total_billable_deliveries || 0}</div>
                <DeliveryBreakdown invoice={invoice} />
              </div>
            </div>

            <div>
              <label className="text-sm font-medium block mb-2">Review Notes</label>
              <textarea
                className="w-full border rounded-md p-2 text-sm"
                rows={3}
                value={approvalNotes}
                onChange={(e) => setApprovalNotes(e.target.value)}
                placeholder="Add notes before approval..."
              />
            </div>

            <div className="flex gap-3">
              <Button
                onClick={() => onApprove()}
                className="flex-1 gap-2 bg-emerald-600 hover:bg-emerald-700"
              >
                <CheckCircle2 className="w-4 h-4" />
                Approve
              </Button>
              {onReject && (
                <Button
                  onClick={() => onReject()}
                  variant="outline"
                  className="gap-2"
                >
                  Reject
                </Button>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
