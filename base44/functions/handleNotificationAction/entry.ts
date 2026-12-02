import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

/**
 * Handles push notification action button clicks from the PWA service worker.
 *
 * Called by map-tile-sw.js when a user taps a button on a persistent push
 * notification (e.g. "Mark Read", "Acknowledge", "Reply"). The SW passes the
 * auth token from the bridge IndexedDB so base44.auth.me() identifies the
 * user who tapped the button.
 *
 * Supported actions:
 *   mark_read   — marks a Message entity as read (only the receiver's own
 *                 messages can be marked; receiver_id must match auth user id).
 *   acknowledge — a driver acknowledges receipt of pending deliveries.
 *                 Sends a Message back to the dispatcher(s) who assigned the
 *                 stops: "[Driver] has Acknowledged receipt of pending deliveries."
 *                 Also sets driver_acknowledged=true + driver_acknowledged_at
 *                 on the matched Delivery records.
 */
export default async function(req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const { action, message_id, delivery_ids, payroll_id } = await req.json();

    // ── mark_read: mark a message as read ──────────────────────────────────
    if (action === 'mark_read' && message_id) {
      // Defense-in-depth: verify the message belongs to this user before
      // marking it (the service-role update bypasses RLS). The filter can
      // throw on invalid/non-existent ids, so wrap it.
      let msg: any = null;
      try {
        const messages = await base44.asServiceRole.entities.Message.filter({ id: message_id });
        msg = messages?.[0] || null;
      } catch { /* treat as not found */ }
      if (!msg) {
        return Response.json({ ok: true, action: 'mark_read', skipped: 'not_found' });
      }
      if (msg.receiver_id !== user.id) {
        return Response.json({ ok: true, action: 'mark_read', skipped: 'not_authorized' });
      }
      await base44.asServiceRole.entities.Message.update(message_id, { read: true });
      return Response.json({ ok: true, action: 'mark_read' });
    }

    // ── acknowledge: driver acknowledges pending deliveries ────────────────
    if (action === 'acknowledge' && Array.isArray(delivery_ids) && delivery_ids.length > 0) {
      // Fetch the matched deliveries (filter one-by-one for SDK compatibility)
      const deliveries = [];
      for (const did of delivery_ids) {
        try {
          const d = await base44.asServiceRole.entities.Delivery.filter({ id: did });
          if (d && d.length > 0) deliveries.push(d[0]);
        } catch { /* skip missing */ }
      }
      if (deliveries.length === 0) {
        return Response.json({ ok: true, action: 'acknowledge', skipped: 'no_deliveries' });
      }

      // Get the driver's AppUser for display name
      const driverAppUsers = await base44.asServiceRole.entities.AppUser.filter({ user_id: user.id });
      const driverAppUser = driverAppUsers?.[0];
      const driverName = driverAppUser?.user_name || user.full_name || 'Driver';

      // Fetch patient names so the dispatcher can see WHO is being acknowledged
      const patientIds = [...new Set(deliveries.map(d => d.patient_id).filter(Boolean))];
      let patientNames: string[] = [];
      for (const pid of patientIds) {
        try {
          const p = await base44.asServiceRole.entities.Patient.filter({ id: pid });
          if (p && p.length > 0 && p[0].full_name) patientNames.push(p[0].full_name);
        } catch { /* skip missing */ }
      }

      // Dynamically build the message content
      const deliveryCount = deliveries.length;
      const deliveryPlural = deliveryCount === 1 ? "delivery" : "deliveries";
      const patientCount = patientNames.length;
      const patientPlural = patientCount === 1 ? "patient" : "patients";
      let messageContent = `${driverName} has Acknowledged receipt of ${deliveryCount} ${deliveryPlural}.`;
      if (patientNames.length > 0) {
        const nameList = patientNames.length <= 4
          ? patientNames.join(", ")
          : `${patientNames.slice(0, 4).join(", ")} + ${patientNames.length - 4} more`;
        messageContent += ` (${patientCount} ${patientPlural}: ${nameList})`;
      }


      // Find recipients: dispatchers for the deliveries' stores + admins + delivery creator
      const storeIds = [...new Set(deliveries.map(d => d.store_id).filter(Boolean))];
      const creatorIds = [...new Set(deliveries.map(d => d.created_by_app_user_id).filter(Boolean))];

      const allAppUsers = await base44.asServiceRole.entities.AppUser.list(200);

      const dispatchers = (allAppUsers || []).filter((au: any) =>
        au.status === 'active' &&
        Array.isArray(au.app_roles) &&
        au.app_roles.includes('dispatcher') &&
        Array.isArray(au.store_ids) &&
        au.store_ids.some((sid: string) => storeIds.includes(sid))
      );

      const admins = (allAppUsers || []).filter((au: any) =>
        au.status === 'active' &&
        Array.isArray(au.app_roles) &&
        au.app_roles.includes('admin')
      );

      const creatorAppUsers = (allAppUsers || []).filter((au: any) => creatorIds.includes(au.id));

      // Combine and deduplicate by user_id
      const allRecipients = [...dispatchers, ...admins, ...creatorAppUsers];
      const seen = new Set<string>();
      let notifiedCount = 0;

      for (const recipient of allRecipients) {
        const rid = recipient.user_id || recipient.id;
        if (!rid || rid === user.id || seen.has(rid)) continue;
        seen.add(rid);

        const conversationId = [user.id, rid].sort().join('_');
        try {
          await base44.asServiceRole.entities.Message.create({
            sender_id: user.id,
            sender_name: driverName,
            receiver_id: rid,
            receiver_name: recipient.user_name || 'User',
            conversation_id: conversationId,
            content: messageContent,
            read: false,
          });
          notifiedCount++;
        } catch { /* skip individual failures */ }
      }

      // Mark deliveries as driver_acknowledged (best-effort, non-blocking for response)
      const updatePayload = delivery_ids.map((id: string) => ({
        id,
        driver_acknowledged: true,
        driver_acknowledged_at: new Date().toISOString(),
      }));
      await base44.asServiceRole.entities.Delivery.bulkUpdate(updatePayload).catch(() => {});

      return Response.json({ ok: true, action: 'acknowledge', notified: notifiedCount });
    }

    // ── confirm_payroll: the driver confirms their own payroll from a push ──
    // OWNER SPEC Dec 1 2026: the payroll reminder push carries a Confirm button
    // on devices that support notification actions, so the driver can confirm
    // without opening the app. This is the same status write the in-app Confirm
    // button makes; it never finalizes an admin-approved or paid cycle, and a
    // driver can only ever confirm their OWN record (checked against auth).
    if (action === 'confirm_payroll' && payroll_id) {
      let record: any = null;
      try {
        const rows = await base44.asServiceRole.entities.Payroll.filter({ id: payroll_id });
        record = rows?.[0] || null;
      } catch { /* treat as not found */ }
      if (!record) {
        return Response.json({ ok: true, action: 'confirm_payroll', skipped: 'not_found' });
      }
      if (String(record.driver_id) !== String(user.id)) {
        return Response.json({ ok: false, action: 'confirm_payroll', error: 'not_your_payroll' }, { status: 403 });
      }
      const status = String(record.status || 'draft');
      if (['driver_finalized', 'admin_finalized', 'paid'].includes(status)) {
        return Response.json({ ok: true, action: 'confirm_payroll', already: true, status });
      }
      await base44.entities.Payroll.update(record.id, {
        status: 'driver_finalized',
        driver_finalized_at: new Date().toISOString(),
      });
      // Owner spec Nov 1 2026: freeze the paid km overrides for this driver +
      // cycle so a later patient-km edit cannot move a confirmed payroll. The
      // in-app path freezes before the write; from a push we freeze right after,
      // and a failure never blocks the confirmation (same rule as the app).
      await base44.functions.invoke('freezePayrollKmOverrides', {
        driver_id: record.driver_id,
        period_start: String(record.pay_period_start || '').slice(0, 10),
        period_end: String(record.pay_period_end || '').slice(0, 10),
      }).catch(() => {});
      return Response.json({
        ok: true,
        action: 'confirm_payroll',
        status: 'driver_finalized',
        period_end: String(record.pay_period_end || '').slice(0, 10),
      });
    }

    return Response.json({ error: 'Unknown action or missing parameters' }, { status: 400 });
  } catch (error) {
    return Response.json({ error: (error as Error).message || 'Unknown error' }, { status: 500 });
  }
}