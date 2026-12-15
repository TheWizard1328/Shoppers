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

/** Did this store pay app fees on a given date, honouring its fee history? */
const buildStoreFeeResolver = (stores) => {
  const historyCache = new Map();
  const sortedHistory = (store) => {
    if (!historyCache.has(store.id)) {
      historyCache.set(store.id, Array.isArray(store.app_fee_history)
        ? [...store.app_fee_history]
          .filter((entry) => entry && entry.effective_date)
          .sort((a, b) => String(a.effective_date).localeCompare(String(b.effective_date)))
        : []);
    }
    return historyCache.get(store.id);
  };
  return (store, dateStr) => {
    if (!store) return false;
    const history = sortedHistory(store);
    if (history.length === 0) return store.pays_app_fees === true;
    let payingFees = false;
    for (const entry of history) {
      if (String(entry.effective_date) <= String(dateStr)) payingFees = entry.pays_app_fees === true;
      else break;
    }
    return payingFees;
  };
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

    // Check for existing invoices for this period
    const existingInvoices = await base44.asServiceRole.entities.Invoice.filter({
      billing_year: year,
      billing_month: month
    });

    if (existingInvoices && existingInvoices.length > 0) {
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
    const wasPayingFeesOnDate = buildStoreFeeResolver(stores);
    const storeIds = new Set(stores.map((store) => store.id));
    const storeById = new Map(stores.map((store) => [store.id, store]));

    const BATCH = 1000;
    const billableByStore = new Map();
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
        const store = storeById.get(storeId);
        const storePaysFees = wasPayingFeesOnDate(store, delivery.delivery_date || periodStart);
        if (!isAppFeePayableDelivery(delivery, storePaysFees)) continue;
        billableByStore.set(storeId, (billableByStore.get(storeId) || 0) + 1);
      }
      if (batch.length < BATCH) break;
      skip += BATCH;
    }

    // A store gets an invoice when it was paying fees at some point in the
    // month, so a store that stopped paying mid-month still gets its partial
    // month instead of vanishing from the run.
    const applicableStores = stores.filter((store) => {
      if (!store) return false;
      if (store.pays_app_fees === true) return true;
      if (billableByStore.has(store.id)) return true;
      const history = Array.isArray(store.app_fee_history) ? store.app_fee_history : [];
      return history.some((entry) => entry?.pays_app_fees === true
        && String(entry.effective_date || '') >= periodStart
        && String(entry.effective_date || '') <= periodEnd);
    });

    if (applicableStores.length === 0) {
      return ok({ error: 'No stores with fee payments enabled' });
    }

    // Invoice numbers continue this year's sequence.
    const allInvoices = await base44.asServiceRole.entities.Invoice.filter({ billing_year: year }).catch(() => []);
    const maxInvoiceNum = (Array.isArray(allInvoices) ? allInvoices : [])
      .map(inv => {
        const match = String(inv?.invoice_number || '').match(/-(\d+)$/);
        return match ? parseInt(match[1], 10) : 0;
      })
      .reduce((max, num) => Math.max(max, num), 0);

    let invoiceCounter = maxInvoiceNum + 1;
    const today = new Date();
    const newInvoices = [];

    for (const store of applicableStores) {
      const totalBillable = billableByStore.get(store.id) || 0;
      const subtotal = Math.round(totalBillable * appFeeRate * 100) / 100;
      const taxes = 0; // Tax follows the store's province in the invoicing build
      const totalDue = Math.round((subtotal + taxes) * 100) / 100;

      const invoiceNumber = `INV-${year}-${pad2(month)}-${String(invoiceCounter).padStart(3, '0')}`;
      invoiceCounter++;

      newInvoices.push({
        invoice_number: invoiceNumber,
        store_id: store.id,
        store_name: store.name,
        store_abbreviation: store.abbreviation,
        billing_year: year,
        billing_month: month,
        billing_start_date: periodStart,
        billing_end_date: periodEnd,
        total_billable_deliveries: totalBillable,
        app_fee_per_delivery: appFeeRate,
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
