// userDevicesAdmin — APP OWNER ONLY device management for OTHER users' devices.
//
// WHY THIS EXISTS (owner report Oct 29 2026): "I am not getting any device data
// for all other users." The UserDevice entity carries row-level security keyed
// on created_by === {{user.email}}, so a client-side read as an admin returns
// only the rows that admin personally created — every other user's devices are
// invisible. Rather than opening the entity up to every authenticated user
// (which would let a driver read/edit/delete another driver's devices), this
// path runs here under the service role after an explicit owner check.
//
// OWNER REQUEST (Dec 20 2026): "only the App Owner should have access to the
// users list on the Devices editor." The gate used to be "any AppUser with the
// admin role"; it is now the App Owner only, matching isAppOwner in
// src/components/utils/userRoles.jsx (pinned owner email or platform user id).
// A plain admin like Riyaz gets a 403 here and never sees the roster, so the
// restriction is real access control rather than a hidden dropdown.
//
// Actions: list | listAll | update | delete | create
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.6';

// Fields an admin may write through this function. Anything else is dropped so
// this can never become a general-purpose entity writer.
const WRITABLE_FIELDS = [
  'device_name',
  'status',
  'is_primary_tracker',
  'device_info',
  'last_active_at',
  // OWNER REQUEST (Dec 25 2026): the Devices panel can ask one device to
  // restart. Without these three fields in the whitelist the request was
  // silently dropped for any device that is not the caller's own.
  'reload_requested_at',
  'reload_requested_by',
  'reload_ack_at',
  'user_id',
  'user_name',
  'device_identifier',
];

const pickWritable = (input) => {
  const out: Record<string, unknown> = {};
  for (const key of WRITABLE_FIELDS) {
    if (input && Object.prototype.hasOwnProperty.call(input, key)) out[key] = input[key];
  }
  return out;
};

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Not authenticated' }, { status: 401 });

    // App Owner only (owner request Dec 20 2026). Keep this list in sync with
    // APP_OWNER_EMAILS / APP_OWNER_PLATFORM_USER_IDS in userRoles.jsx.
    const OWNER_EMAILS = [
      'tauberr1328@gmail.com',   // Robert, the pinned app owner
      'the.wizard@live.ca',      // second owner login
      'wizardworxx@gmail.com',   // owner-test account (AppUser "Store Owners")
    ];
    const OWNER_PLATFORM_USER_IDS = [
      '68570f3cd01bfa2d2408a9d7', // pinned app owner (Robert)
      '6858c6e23c5db36f32c5f278', // wizardworxx@gmail.com
    ];
    const requesterEmail = String(user.email || '').toLowerCase();
    const isAppOwner =
      (requesterEmail && OWNER_EMAILS.includes(requesterEmail)) ||
      OWNER_PLATFORM_USER_IDS.includes(String(user.id || ''));
    if (!isAppOwner) return Response.json({ error: 'App Owner only' }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || '').trim();

    if (action === 'listAll') {
      // Every device across every user — used to colour the admin's "View
      // devices for" list (green/yellow/red/blue by domain migration).
      const all = await base44.asServiceRole.entities.UserDevice.filter({}).catch(() => []);
      return Response.json({
        devices: (Array.isArray(all) ? all : []).map((d) => ({
          id: d.id,
          user_id: d.user_id,
          device_name: d.device_name,
          device_identifier: d.device_identifier,
          status: d.status,
          host: d.host || d.device_info?.host || null,
        })),
      });
    }

    if (action === 'list') {
      const userId = String(body?.userId || '').trim();
      if (!userId) return Response.json({ error: 'Missing userId' }, { status: 400 });
      const devices = await base44.asServiceRole.entities.UserDevice.filter({ user_id: userId });
      const sorted = (devices || []).sort(
        (a, b) => new Date(b?.last_active_at || 0).getTime() - new Date(a?.last_active_at || 0).getTime()
      );
      return Response.json({ devices: sorted });
    }

    if (action === 'update') {
      const id = String(body?.id || '').trim();
      if (!id) return Response.json({ error: 'Missing id' }, { status: 400 });
      const updates = pickWritable(body?.updates);
      if (!Object.keys(updates).length) return Response.json({ error: 'Nothing to update' }, { status: 400 });
      const updated = await base44.asServiceRole.entities.UserDevice.update(id, updates);
      return Response.json({ device: updated });
    }

    if (action === 'delete') {
      const id = String(body?.id || '').trim();
      if (!id) return Response.json({ error: 'Missing id' }, { status: 400 });
      await base44.asServiceRole.entities.UserDevice.delete(id);
      return Response.json({ deleted: id });
    }

    if (action === 'create') {
      const record = pickWritable(body?.record);
      if (!record.user_id || !record.device_name || !record.device_identifier) {
        return Response.json({ error: 'Missing user_id / device_name / device_identifier' }, { status: 400 });
      }
      if (record.status === undefined) record.status = 'active';
      const created = await base44.asServiceRole.entities.UserDevice.create(record);
      return Response.json({ device: created });
    }

    return Response.json({ error: `Unknown action: ${action}` }, { status: 400 });
  } catch (error) {
    return Response.json({ error: String((error as Error)?.message || error) }, { status: 500 });
  }
});
