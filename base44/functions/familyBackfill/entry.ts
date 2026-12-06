import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';

/**
 * familyBackfill — stamp family_id on records that predate family scoping.
 *
 * OWNER REQUEST (Dec 6 2026): every entity row carries a family_id so records can be
 * linked and filtered per family. Rows created before that field existed have no
 * family, and the app treats those as the signed-in family's so nothing breaks in the
 * meantime. This function fills them in properly.
 *
 * Run it repeatedly until every entity reports remaining: 0 — each call is bounded so
 * a big table (Delivery, RemoteLogEntry, PatientGPSLog) cannot time out the function.
 *
 * Body: { family_id, entities?: string[], limit?: number, dry_run?: boolean }
 * Owner-only, or a service call.
 */

const OWNER_EMAILS = new Set(['tauberr1328@gmail.com', 'the.wizard@live.ca']);

const ENTITIES = [
  'AdminMetricsChunk', 'AdminMetricsSummary', 'AppSettings', 'AppUser', 'City',
  'CodBadgeChangeLog', 'Company', 'ComplianceDocument', 'ConversationGroup',
  'CyclingLocation', 'Delivery', 'DeliveryBreadcrumbs', 'DemoAppUser', 'DemoPatient',
  'DemoRoute', 'DemoSettings', 'DemoStore', 'DocAccessRequest', 'DocAuditLog',
  'DriverAssistantFeedback', 'DriverAvailabilityRequest', 'DriverDailyActivity',
  'DriverDailyTotals', 'DriverDocument', 'DriverOverviewStatsCache',
  'DriverScheduleOverride', 'DutyStatusLog', 'EmergencyAlert', 'EmergencyAlertLog',
  'GoogleAPILog', 'IntegrationUsageLog', 'InterStoreLocation', 'InviteToken',
  'Invoice', 'KmRefreshLog', 'Message', 'MessageRule', 'NotificationTemplate',
  'OptimizationAuditLog', 'Patient', 'PatientAnalysisResult', 'PatientGPSLog',
  'PatientPortalPresence', 'Payroll', 'PayrollSummary', 'PendingCardSwipe',
  'PushSubscription', 'RemoteLogEntry', 'RemoteLoggingSettings', 'RxAssistSession',
  'RxTempLogs', 'SquareBalanceSnapshot', 'SquareCardTransfer', 'SquareLedgerEntry',
  'SquareTrueUp', 'Store', 'StoreAssignment', 'StoreSlot', 'TimeTracking', 'UserDevice',
  'UserInvitation', 'UserSettings', 'WebSocketDiagnostic', 'WinterModeSetting',
];

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);

    let email = '';
    try {
      const me = await base44.auth.me();
      email = String(me?.email || '').toLowerCase();
    } catch {
      email = [...OWNER_EMAILS][0]; // service call
    }
    if (email && !OWNER_EMAILS.has(email)) {
      return Response.json({ error: 'forbidden', message: 'Owner only' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const familyId = String(body.family_id || '').trim();
    if (!familyId) {
      return Response.json({ error: 'missing_family_id', message: 'Pass the family_id to stamp onto legacy rows.' }, { status: 400 });
    }
    const limit = Math.min(Math.max(Number(body.limit) || 300, 1), 800);
    const dryRun = body.dry_run === true;
    const targets = Array.isArray(body.entities) && body.entities.length
      ? body.entities.filter((name) => ENTITIES.includes(name))
      : ENTITIES;

    const report = {};

    for (const name of targets) {
      const result = { scanned: 0, stamped: 0, remaining: 0, error: null };
      try {
        const rows = await base44.asServiceRole.entities[name].list('-created_date', limit);
        result.scanned = rows.length;
        const legacy = rows.filter((row) => !row.family_id);
        result.remaining = Math.max(rows.length - legacy.length, 0) === rows.length ? rows.length : 0;

        for (const row of legacy) {
          if (dryRun) { result.stamped++; continue; }
          try {
            await base44.asServiceRole.entities[name].update(row.id, { family_id: familyId });
            result.stamped++;
          } catch (err) {
            result.error = String(err?.message || err);
          }
        }

        // A full page with every row already stamped means the table is done.
        result.remaining = rows.length >= limit ? 1 : 0;
      } catch (err) {
        result.error = String(err?.message || err);
      }
      report[name] = result;
    }

    const stamped = Object.values(report).reduce((sum, r) => sum + r.stamped, 0);
    const stillOpen = Object.entries(report).filter(([, r]) => r.remaining > 0).map(([n]) => n);

    return Response.json({
      ok: true,
      family_id: familyId,
      dry_run: dryRun,
      stamped,
      entities_open: stillOpen,
      report,
      next: stillOpen.length ? 'Run again; those entities still had a full page to scan.' : 'Every entity scanned to the end.',
    });
  } catch (err) {
    return Response.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
});
