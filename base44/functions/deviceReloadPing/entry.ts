// deviceReloadPing — a device asks about ITS OWN restart request.
//
// WHY THIS EXISTS (owner request Dec 25 2026): the Devices panel lets the App
// Owner restart ONE device by stamping reload_requested_at on that device's
// UserDevice row. A device normally reads its own row directly, but UserDevice is
// RLS-scoped to created_by === {{user.email}} and a row the owner added from the
// panel was created under the service role, so that device cannot read its own
// row at all and would never see the request. This function reads it under the
// service role but SCOPED HARD to the caller: their own user_id plus the exact
// device_identifier they claim, so one device can never see or ack another's.
//
// Actions: peek (default) | ack
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.6';

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Not authenticated' }, { status: 401 });

    const body = await req.json().catch(() => ({} as Record<string, unknown>));
    const deviceIdentifier = String((body as Record<string, unknown>)?.device_identifier || '').trim();
    if (!deviceIdentifier) return Response.json({ error: 'Missing device_identifier' }, { status: 400 });

    const rows = await base44.asServiceRole.entities.UserDevice.filter({
      user_id: user.id,
      device_identifier: deviceIdentifier
    });
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return Response.json({ device: null });

    if (String((body as Record<string, unknown>)?.action || '') === 'ack') {
      const updated = await base44.asServiceRole.entities.UserDevice.update(row.id, {
        reload_ack_at: new Date().toISOString()
      });
      return Response.json({ device: updated });
    }

    return Response.json({
      device: {
        id: row.id,
        device_identifier: row.device_identifier,
        reload_requested_at: row.reload_requested_at || null,
        reload_ack_at: row.reload_ack_at || null
      }
    });
  } catch (error) {
    return Response.json({ error: String((error as Error)?.message || error) }, { status: 500 });
  }
});
