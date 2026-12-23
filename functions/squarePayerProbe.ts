import { createClientFromRequest } from 'npm:@base44/sdk@0.8.68';

/**
 * ONE-OFF DIAGNOSTIC (Dec 22 2026, owner: "it is still showing Mathew as the
 * collector, Should be Robert"). Read-only: answers whether Square can name the
 * driver who rang a card payment at all.
 *
 *   POST { paymentId }        -> that payment's team member + resolved name
 *   POST { squareId }         -> accepts "<paymentId>:<deliveryId>" too
 *
 * Returns the payment's team_member_id, the team member's real name, the order's
 * created_by_team_member_id, and the app's own AppUser names so the match rule can
 * be checked against reality.
 */
Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const payload = await req.json().catch(() => ({}));
    const raw = String(payload?.paymentId || payload?.squareId || '');
    const paymentId = raw.split(':')[0];
    const accessToken = Deno.env.get('SQUARE_ACCESS_TOKEN');
    if (!accessToken) return Response.json({ error: 'SQUARE_ACCESS_TOKEN not configured' }, { status: 500 });
    if (!paymentId) return Response.json({ error: 'paymentId required' }, { status: 400 });

    const sq = async (path) => {
      const r = await fetch(`https://connect.squareup.com${path}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}`, 'Square-Version': '2025-01-23' },
      });
      const j = await r.json().catch(() => ({}));
      return { status: r.status, body: j };
    };

    const pay = await sq(`/v2/payments/${paymentId}`);
    const p = pay?.body?.payment || null;
    let teamMember = null;
    if (p?.team_member_id) {
      const tm = await sq(`/v2/team-members/${p.team_member_id}`);
      const t = tm?.body?.team_member;
      teamMember = t ? {
        id: t.id,
        given_name: t.given_name || null,
        family_name: t.family_name || null,
        full_name: [t.given_name, t.family_name].filter(Boolean).join(' ') || null,
        status: t.status || null,
      } : { error: tm?.body?.errors || null };
    }
    let order = null;
    if (p?.order_id) {
      const o = await sq(`/v2/orders/${p.order_id}`);
      const ord = o?.body?.order;
      order = ord ? {
        id: ord.id,
        created_by_team_member_id: ord.created_by_team_member_id || null,
        location_id: ord.location_id || null,
        created_at: ord.created_at || null,
      } : { error: o?.body?.errors || null };
    }
    const users = await base44.asServiceRole.entities.AppUser.list('-updated_date', 200).catch(() => []) || [];

    return Response.json({
      paymentId,
      payment: p ? {
        id: p.id,
        status: p.status || null,
        team_member_id: p.team_member_id || null,
        order_id: p.order_id || null,
        location_id: p.location_id || null,
        created_at: p.created_at || null,
        amount_cents: p.amount_money?.amount ?? null,
        card_brand: p.card_details?.card?.card_brand || null,
        last4: p.card_details?.card?.last_4 || null,
        entry_method: p.card_details?.entry_method || null,
      } : { status: pay.status, errors: pay.body?.errors || null },
      teamMember,
      order,
      appUsers: (users || []).map((u) => ({ id: u.id, user_name: u.user_name || null, full_name: u.full_name || null, role: u.role || null })),
    });
  } catch (err) {
    return Response.json({ error: String(err?.message || err) }, { status: 500 });
  }
});
