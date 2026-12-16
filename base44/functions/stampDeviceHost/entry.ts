// stampDeviceHost — records WHICH DOMAIN this device is running on.
//
// Owner report Oct 29 2026: "the logged in domain is not being saved at all to
// the device settings data" — the Devices panel showed "not recorded yet" for
// every device. Two reasons this can silently fail from the client:
//   1. UserDevice carries row-level security keyed on created_by ===
//      {{user.email}}, so a device whose record was created by a DIFFERENT
//      account (e.g. an admin registering it, or a service-role write) cannot
//      update its own row at all — the write 403s with no visible symptom.
//   2. The 5-minute up-sync only fires while the app is foregrounded, so a
//      fresh reload can look like "nothing saved" for a long time.
// This function is callable by ANY signed-in user but only ever touches the
// caller's OWN device record (user_id must equal the authenticated auth id),
// writes under the service role, and merges device_info so nothing else is lost.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

const normalizeHost = (raw: unknown) => {
  const host = String(raw || '').trim().toLowerCase();
  if (!host) return '';
  return host.slice(0, 200);
};

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Not authenticated' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const deviceIdentifier = String(body?.deviceIdentifier || '').trim();
    const host = normalizeHost(body?.host);
    // Shell stamp (owner request Dec 12 2026): "I need to know have the ability
    // to know if the user is using Chrome/PWA, or APK." Same self-scoped write,
    // so a device that was registered before this existed picks it up on its
    // next boot without re-registering.
    const rawShell = String(body?.shell || '').trim().toLowerCase();
    const shell = ['apk', 'pwa', 'browser'].includes(rawShell) ? rawShell : '';
    // HEARTBEAT (owner report Dec 16 2026 — the recurring "put, post errors"): a
    // device whose UserDevice row was created by ANOTHER account cannot update it
    // at all, so its 5-minute last_active_at write 403s forever. The client now
    // hands that heartbeat to this service-role function instead of retrying a
    // write that can never succeed.
    const rawLastActive = String(body?.lastActiveAt || '').trim();
    const lastActiveAt = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z?$/.test(rawLastActive) ? rawLastActive : '';
    if (!deviceIdentifier) return Response.json({ error: 'Missing deviceIdentifier' }, { status: 400 });
    if (!host && !shell && !lastActiveAt) return Response.json({ error: 'Missing host, shell and lastActiveAt' }, { status: 400 });

    // Self-scoped only: the caller's auth id is the UserDevice.user_id key.
    const authId = String(user.id);
    const rows = await base44.asServiceRole.entities.UserDevice.filter({
      user_id: authId,
      device_identifier: deviceIdentifier,
    }).catch(() => []);
    const rec = Array.isArray(rows) ? rows[0] : null;
    if (!rec?.id) return Response.json({ skipped: 'device record not found' });

    const deviceInfo = rec.device_info && typeof rec.device_info === 'object' ? { ...rec.device_info } : {};
    const hostSame = !host || (rec.host === host && deviceInfo.host === host);
    const shellSame = !shell || (rec.shell === shell && deviceInfo.shell === shell);
    if (hostSame && shellSame && !lastActiveAt) return Response.json({ unchanged: true, host, shell });

    if (host) deviceInfo.host = host;
    if (shell) deviceInfo.shell = shell;
    // Write BOTH the flat fields and the nested mirrors. Older SDK builds filter
    // undeclared nested device_info keys out of the payload, which is exactly
    // how the first version of this function returned 200 while saving nothing.
    const updated = await base44.asServiceRole.entities.UserDevice.update(rec.id, {
      ...(host ? { host } : {}),
      ...(shell ? { shell } : {}),
      ...(lastActiveAt ? { last_active_at: lastActiveAt } : {}),
      device_info: deviceInfo,
    });
    const savedHost = updated?.host || updated?.device_info?.host || null;
    const savedShell = updated?.shell || updated?.device_info?.shell || null;
    return Response.json({
      host: savedHost || host,
      shell: savedShell || shell,
      saved: (!host || savedHost === host) && (!shell || savedShell === shell),
      device: updated,
    });
  } catch (error) {
    return Response.json({ error: String((error as Error)?.message || error) }, { status: 500 });
  }
});
