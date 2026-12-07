// twinWatchPing — the event half of the duplicate-stop watcher (Dec 7 2026).
//
// OWNER REQUEST: "Yes this sounds a little bit better. Let's try it without the
// 5-minute backup first and we'll keep it linked to all drivers not just the two
// mentioned. Just in case."
//
// The Delivery entity trigger fires this the moment a finished stop reaches the
// server (a create carrying status completed or failed). The duplicate arrives as
// a brand-new row — a leftover temp_delivery_ row pushed up in the same flush that
// carries the completion — so create-time is the correct hook; a status-transition
// hook would fire on the original stop before the twin exists.
//
// All the deciding stays in the agent app's pwaStopWatch (it reads RxDeliver's
// entities, groups by delivery_id and by patient+store, drops failed/cancelled
// attempts and COD retry artifacts, and records one StopTwinAlert per twin). This
// function only has to wake it up, so there is no second copy of the rules here.
//
// The agent app has no log tables and this app has no WhatsApp activity, so the
// alert itself is delivered by the agent app's StopTwinAlert create trigger.
//
// Proceeds when unauthenticated (workflow step); requires admin if a user session
// is present. Cross-app base44.functions.invoke does not forward auth, so the call
// is a plain fetch to the agent function's public URL.

import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }

const AGENT_CHECK_URL = 'https://base44.app/api/apps/69f0c6983e41b169cdc3be5b/functions/pwaStopWatch';

const requireAdminIfAuthenticated = async (b44) => {
  const user = await b44.auth.me().catch(() => null);
  if (user && user.role !== 'admin') throw new HttpError(403, 'Forbidden');
};

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    await requireAdminIfAuthenticated(base44);

    const body = await req.json().catch(() => ({}));

    const res = await fetch(AGENT_CHECK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'rxdeliver-delivery-create',
        delivery_id: body.delivery_id ?? null,
        driver_id: body.driver_id ?? null,
      }),
    });

    const out = await res.json().catch(() => ({}));
    return Response.json({
      ok: res.ok,
      forwarded: true,
      alert: out?.alert === true,
      check: out,
    });
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    return Response.json({ ok: false, error: String(e?.message || e) }, { status });
  }
});
