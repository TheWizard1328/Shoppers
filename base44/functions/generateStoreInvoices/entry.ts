// Redeployed on 2026-03-28
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.6';

/**
 * Billable-delivery rules, kept identical to calculateAppFeesForPayroll so an
 * invoice can never disagree with the app fees payroll charges for the same
 * month: regular pickups, no-charge stops and non-terminal stops are not
 * billable; an after-hours pickup counts once it is completed or cancelled;
 * everything else counts when it is completed or failed (inter-store legs
 * included, since they carry no patient_id but are not regular pickups).
 */
const isCompletedStatus = (delivery) => delivery?.status === 'completed';
const isFailedStatus = (delivery) => delivery?.status === 'failed';
const isCancelledStatus = (delivery) => delivery?.status === 'cancelled';
const isAfterHoursPickupDelivery = (delivery) => delivery?.after_hours_pickup === true;
const isPatientOrTransferDelivery = (delivery) => !!delivery?.patient_id;
const isInterStoreDelivery = (delivery) => {
  const id = String(delivery?.delivery_id || '').toUpperCase();
  return id.startsWith('ISD-') || id.startsWith('ISP-');
};
const isRegularPickupDelivery = (delivery) => !isAfterHoursPickupDelivery(delivery)
  && !isPatientOrTransferDelivery(delivery)
  && !isInterStoreDelivery(delivery);
const isDriverPayableDelivery = (delivery) => {
  if (!delivery || delivery.no_charge === true) return false;
  if (isAfterHoursPickupDelivery(delivery)) {
    return isCompletedStatus(delivery) || isCancelledStatus(delivery);
  }
  return isCompletedStatus(delivery) || isFailedStatus(delivery);
};
const isAppFeePayableDelivery = (delivery, storePaysFees) => {
  if (!delivery || !storePaysFees || delivery.no_charge === true) return false;
  if (isRegularPickupDelivery(delivery)) return false;
  return isDriverPayableDelivery(delivery);
};

const pad2 = (value) => String(value).padStart(2, '0');
const ok = (payload) => Response.json(payload);

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();

    // ADMIN / APP-OWNER ONLY.
    // The app owner is the pinned platform account, the same rule isAppOwner()
    // uses in src/components/utils/userRoles.jsx. In-app admins are AppUser rows
    // carrying app_roles 'admin' (Robert, Riyaz, Ana Marie), which is exactly the
    // audience the Store Invoices page is shown to.
    const PINNED_OWNER_PLATFORM_USER_ID = '68570f3cd01bfa2d2408a9d7';
    if (!user) {
      return Response.json({ error: 'Forbidden: Admin access required' }, { status: 403 });
    }
    const isPinnedAppOwner = user.role === 'admin' && user.id === PINNED_OWNER_PLATFORM_USER_ID;
    let callerAppRoles = [];
    if (!isPinnedAppOwner) {
      try {
        const callerRows = await base44.asServiceRole.entities.AppUser.filter({ user_id: user.id });
        const callerRow = Array.isArray(callerRows) ? callerRows[0] : null;
        callerAppRoles = Array.isArray(callerRow?.app_roles) ? callerRow.app_roles : [];
      } catch (_) {
        callerAppRoles = [];
      }
    }
    if (!isPinnedAppOwner && !callerAppRoles.includes('admin')) {
      return Response.json({ error: 'Forbidden: Admin access required' }, { status: 403 });
    }

    let body = {};
    try {
      const text = await req.text();
      if (text) body = JSON.parse(text);
    } catch (_) {
      body = {};
    }
    const year = parseInt(body?.year, 10);
    const month = parseInt(body?.month, 10);

    if (!year || !month || month < 1 || month > 12) {
      return ok({ error: 'Invalid year or month' });
    }

    // ── RENUMBER AN EXISTING PERIOD ───────────────────────────────────────────
    // OWNER REQUEST (Dec 15 2026): invoice numbers must follow store sort order
    // ("the invoices should be created in the order of the store orders so the
    // invoice numbering flows 001-..."). Generation now does that, but invoices
    // generated before the change kept their old numbers, so this action rewrites
    // a period's numbers into store order. Drafts only: an approved, sent, paid
    // or overdue invoice number must never move.
    if (body?.renumber === true) {
      const periodInvoices = await base44.asServiceRole.entities.Invoice.filter({
        billing_year: year,
        billing_month: month
      });
      if (!Array.isArray(periodInvoices) || periodInvoices.length === 0) {
        return ok({ error: 'No invoices found for this period' });
      }
      const locked = periodInvoices.filter((inv) => !['draft', 'pending_approval'].includes(String(inv?.status || 'draft')));
      if (locked.length > 0) {
        return ok({
          error: 'Only draft invoices can be renumbered',
          lockedInvoices: locked.map((inv) => ({ invoice_number: inv.invoice_number, status: inv.status }))
        });
      }

      const storesForOrder = await base44.asServiceRole.entities.Store.list('', 5000).catch(() => []);
      const orderByStoreId = new Map((Array.isArray(storesForOrder) ? storesForOrder : []).map((store) => {
        const raw = store?.sort_order;
        const num = typeof raw === 'number' ? raw : parseFloat(raw);
        return [store.id, Number.isFinite(num) ? num : Number.MAX_SAFE_INTEGER];
      }));

      const ordered = [...periodInvoices].sort((a, b) => {
        const diff = (orderByStoreId.get(a.store_id) ?? Number.MAX_SAFE_INTEGER)
          - (orderByStoreId.get(b.store_id) ?? Number.MAX_SAFE_INTEGER);
        if (diff !== 0) return diff;
        const companyDiff = String(a.company_name || '').localeCompare(String(b.company_name || ''));
        if (companyDiff !== 0) return companyDiff;
        return String(a.store_name || '').localeCompare(String(b.store_name || ''));
      });

      const updates = [];
      const numbers = [];
      ordered.forEach((inv, index) => {
        const nextNumber = `INV-${year}-${pad2(month)}-${String(index + 1).padStart(3, '0')}`;
        numbers.push({ store_name: inv.store_name, company_name: inv.company_name || '', from: inv.invoice_number, to: nextNumber });
        if (inv.invoice_number !== nextNumber) {
          updates.push({ id: inv.id, invoice_number: nextNumber });
        }
      });

      for (const update of updates) {
        await base44.asServiceRole.entities.Invoice.update(update.id, { invoice_number: update.invoice_number });
      }

      return ok({ renumbered: updates.length, total: ordered.length, numbers });
    }

    // Check for existing invoices for this period
    const existingInvoices = await base44.asServiceRole.entities.Invoice.filter({
      billing_year: year,
      billing_month: month
    });

    if (existingInvoices && existingInvoices.length > 0) {
      // Regenerating a month the admin has not approved yet: the drafts are
      // replaced instead of being refused, so a store that was missing from an
      // earlier run can be added. Anything past draft (approved, sent, paid,
      // overdue) is never deleted, and then the run refuses as before.
      const replaceable = body?.replace_drafts === true
        && existingInvoices.every((inv) => String(inv?.status || 'draft') === 'draft');
      if (!replaceable) {
        return ok({
          error: 'Invoices already exist for this period',
          existingCount: existingInvoices.length,
          existingInvoices: existingInvoices.map(inv => ({
            id: inv.id,
            store_name: inv.store_name,
            status: inv.status
          }))
        });
      }
      for (const inv of existingInvoices) {
        await base44.asServiceRole.entities.Invoice.delete(inv.id);
      }
    }

    const lastDayNumber = new Date(year, month, 0).getDate();
    const periodStart = `${year}-${pad2(month)}-01`;
    const periodEnd = `${year}-${pad2(month)}-${pad2(lastDayNumber)}`;

    // Stores + the global app fee rate.
    const [storesRaw, settings] = await Promise.all([
      base44.asServiceRole.entities.Store.list('', 5000).catch(() => []),
      base44.asServiceRole.entities.AppSettings.filter({ setting_key: 'refresh_intervals' }).catch(() => [])
    ]);
    const stores = Array.isArray(storesRaw) ? storesRaw : [];
    const appFeeRate = parseFloat(settings?.[0]?.setting_value?.app_fees_per_delivery) || 0;

    if (stores.length === 0) {
      return ok({ error: 'No stores found' });
    }

    // ── BILLABLE COUNTS ───────────────────────────────────────────────────────
    // OWNER REPORT (Dec 15 2026): "just got an error 500 when trying to generate
    // Admin invoices." Root cause: this function asked
    // getAdminMetricsAndPayrollData for the month with adminMetricsCityId 'all',
    // and that function rejects 'all' with a 400 ("City selection is required for
    // admin metrics"), so the SDK threw an AxiosError and the page only ever saw
    // a 500. The invoice needs one thing from metrics — how many billable
    // deliveries each store ran in the month — so it is now counted straight
    // from the Delivery entity with the same billable rule payroll uses, and the
    // fragile cross-function call is gone.
    const storeIds = new Set(stores.map((store) => store.id));

    // Company names, so a shared store's invoice can name the company it bills.
    const companiesRaw = await base44.asServiceRole.entities.Company.list('', 500).catch(() => []);
    const companyNameById = new Map((Array.isArray(companiesRaw) ? companiesRaw : [])
      .filter((c) => c && c.id)
      .map((c) => [c.id, c.name || c.company_name || '']));

    // Billable counts are grouped per store AND per company (owner decision
    // Dec 14 2026: a store shared by two companies bills each of them for its
    // own deliveries), with the delivery breakdown kept for the invoice rows.
    const emptyBucket = () => ({
      total: 0, completed: 0, failed: 0, interstore: 0, returns: 0, after_hours: 0
    });
    const buckets = new Map(); // `${storeId}::${companyId}` -> bucket
    const bucketKey = (storeId, companyId) => `${storeId}::${companyId || ''}`;
    const bucketFor = (storeId, companyId) => {
      const key = bucketKey(storeId, companyId);
      if (!buckets.has(key)) buckets.set(key, { store_id: storeId, company_id: companyId || null, ...emptyBucket() });
      return buckets.get(key);
    };

    const BATCH = 1000;
    let fetched = 0;
    let skip = 0;
    while (true) {
      const batch = await base44.asServiceRole.entities.Delivery.filter(
        {
          status: { $in: ['completed', 'failed', 'cancelled'] },
          delivery_date: { $gte: periodStart, $lte: periodEnd }
        },
        'delivery_date',
        BATCH,
        skip
      ).catch((error) => {
        console.error('Delivery fetch failed:', error?.message);
        return [];
      });
      if (!Array.isArray(batch) || batch.length === 0) break;
      fetched += batch.length;
      for (const delivery of batch) {
        const storeId = delivery?.store_id;
        if (!storeId || !storeIds.has(storeId)) continue;
        // Counts are classified exactly as before, but no longer gated on the
        // store's own fee switch: a store that is not set up to pay app fees is
        // still invoiced and still shows what it ran that month.
        if (!isAppFeePayableDelivery(delivery, true)) continue;
        const bucket = bucketFor(storeId, delivery.company_id || null);
        bucket.total += 1;
        if (isAfterHoursPickupDelivery(delivery)) bucket.after_hours += 1;
        else if (isInterStoreDelivery(delivery)) bucket.interstore += 1;
        else if (isCompletedStatus(delivery)) bucket.completed += 1;
        else if (isFailedStatus(delivery)) {
          bucket.failed += 1;
          if (/Return/i.test(String(delivery.patient_name || ''))) bucket.returns += 1;
        }
      }
      if (batch.length < BATCH) break;
      skip += BATCH;
    }

    // Keep a per-store total for the "was this store billed at all" test.
    const billableByStore = new Map();
    buckets.forEach((bucket) => {
      billableByStore.set(bucket.store_id, (billableByStore.get(bucket.store_id) || 0) + bucket.total);
    });

    // OWNER REPORT (Dec 15 2026): "when a company admin generates invoices it
    // should be for all the stores for that admins company. ie: Riyaz and Robert
    // should get invoices for all 12 active stores. I am only seeing the 8 that
    // are paying App Fees." Coverage is therefore every ACTIVE store of the
    // company being invoiced, fee payer or not, instead of only the stores with
    // pays_app_fees switched on. A store with no fee switch and nothing delivered
    // is the one exception, since it has nothing to invoice.
    const companyFilter = body?.company_id ? String(body.company_id) : null;
    const storeCompanyId = (store) => store?.company_id
      || (Array.isArray(store?.company_ids) ? store.company_ids[0] : null);
    const paysFeesInPeriod = (store) => {
      if (store?.pays_app_fees === true) return true;
      const history = Array.isArray(store?.app_fee_history) ? store.app_fee_history : [];
      return history.some((entry) => entry?.pays_app_fees === true
        && String(entry.effective_date || '') >= periodStart
        && String(entry.effective_date || '') <= periodEnd);
    };
    const applicableStores = stores.filter((store) => {
      if (!store) return false;
      if (String(store.status || 'active') !== 'active') return false;
      if (companyFilter && String(storeCompanyId(store) || '') !== companyFilter) return false;
      if (paysFeesInPeriod(store)) return true;
      return billableByStore.has(store.id);
    });

    if (applicableStores.length === 0) {
      return ok({ error: 'No active stores to invoice for this period' });
    }

    // Invoice numbers are per billing month and run in store sort order, so
    // December reads 001, 002, 003... down the store list the page shows.
    // OWNER REQUEST (Dec 15 2026): "the invoices should be created in the order
    // of the store orders so the invoice numbering flows 001-..." The sequence
    // used to follow whatever order Store.list returned, which is why Kingsway
    // was -008 while sitting fifth on the page.
    const monthInvoices = await base44.asServiceRole.entities.Invoice.filter({
      billing_year: year,
      billing_month: month
    }).catch(() => []);
    const maxInvoiceNum = (Array.isArray(monthInvoices) ? monthInvoices : [])
      .map(inv => {
        const match = String(inv?.invoice_number || '').match(/-(\d+)$/);
        return match ? parseInt(match[1], 10) : 0;
      })
      .reduce((max, num) => Math.max(max, num), 0);

    let invoiceCounter = maxInvoiceNum + 1;
    const today = new Date();
    const newInvoices = [];

    // Stores are numbered in their own sort_order (the same order the stats
    // card, store pickers and the invoices page use), with a store that has no
    // sort_order last and the store name as the tie-break.
    const sortOrderOf = (store) => {
      const value = store?.sort_order;
      const num = typeof value === 'number' ? value : parseFloat(value);
      return Number.isFinite(num) ? num : Number.MAX_SAFE_INTEGER;
    };
    const orderedStores = [...applicableStores].sort((a, b) => {
      const diff = sortOrderOf(a) - sortOrderOf(b);
      if (diff !== 0) return diff;
      return String(a?.name || '').localeCompare(String(b?.name || ''));
    });

    const storeRows = [];
    for (const store of orderedStores) {
      const storeBuckets = [];
      buckets.forEach((bucket) => { if (bucket.store_id === store.id) storeBuckets.push(bucket); });
      // A store that pays fees but ran nothing this month still gets its zero
      // invoice, so the store list on the page never has a silent gap.
      if (storeBuckets.length === 0) {
        storeBuckets.push({ store_id: store.id, company_id: null, ...emptyBucket() });
      }
      storeBuckets
        .sort((a, b) => String(a.company_id || '').localeCompare(String(b.company_id || '')))
        .forEach((bucket) => storeRows.push({ store, bucket }));
    }

    for (const { store, bucket } of storeRows) {
      const totalBillable = bucket.total;
      // A store that does not pay app fees still gets its invoice, at a zero
      // rate, so the invoice never disagrees with what payroll charges.
      const storeRate = paysFeesInPeriod(store) ? appFeeRate : 0;
      const subtotal = Math.round(totalBillable * storeRate * 100) / 100;
      const taxes = 0; // Tax follows the store's province in the invoicing build
      const totalDue = Math.round((subtotal + taxes) * 100) / 100;

      const invoiceNumber = `INV-${year}-${pad2(month)}-${String(invoiceCounter).padStart(3, '0')}`;
      invoiceCounter++;

      newInvoices.push({
        invoice_number: invoiceNumber,
        store_id: store.id,
        store_name: store.name,
        store_abbreviation: store.abbreviation,
        company_id: bucket.company_id || null,
        company_name: bucket.company_id ? (companyNameById.get(bucket.company_id) || '') : '',
        billing_year: year,
        billing_month: month,
        billing_start_date: periodStart,
        billing_end_date: periodEnd,
        total_billable_deliveries: totalBillable,
        completed_deliveries: bucket.completed,
        failed_deliveries: bucket.failed,
        interstore_deliveries: bucket.interstore,
        return_deliveries: bucket.returns,
        after_hours_deliveries: bucket.after_hours,
        app_fee_per_delivery: storeRate,
        subtotal,
        taxes,
        total_amount_due: totalDue,
        status: 'draft',
        created_at: today.toISOString(),
        notes: ''
      });
    }

    if (newInvoices.length === 0) {
      return ok({ error: 'No invoices to generate for this period' });
    }

    const createdInvoices = await base44.asServiceRole.entities.Invoice.bulkCreate(newInvoices);

    return ok({
      success: true,
      message: `Generated ${createdInvoices.length} invoices for ${year}-${pad2(month)}`,
      deliveriesScanned: fetched,
      appFeeRate,
      invoices: createdInvoices.map(inv => ({
        id: inv.id,
        invoice_number: inv.invoice_number,
        store_name: inv.store_name,
        total_billable_deliveries: inv.total_billable_deliveries,
        total_amount_due: inv.total_amount_due,
        status: inv.status
      }))
    });
  } catch (error) {
    console.error('Error generating invoices:', error?.message || error);
    return ok({ error: error?.message || 'Unable to generate invoices' });
  }
});
