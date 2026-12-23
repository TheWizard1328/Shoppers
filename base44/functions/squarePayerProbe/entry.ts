/**
 * ONE-OFF DIAGNOSTIC (Dec 22 2026, owner: "it is still showing Mathew as the
 * collector, Should be Robert"). Read-only: answers whether Square can name the
 * driver who rang a card payment, using THIS app's own Square credential.
 *
 *   POST { paymentId }            -> that payment's team member + resolved name
 *   POST { squareId }             -> accepts "<paymentId>:<deliveryId>" too
 *   POST { listTeamMembers: true } -> every Square team member on the account
 */
Deno.serve(async (req) => {
  try {
    const payload = await req.json().catch(() => ({}));
    const accessToken = Deno.env.get('SQUARE_ACCESS_TOKEN');
    if (!accessToken) return Response.json({ error: 'SQUARE_ACCESS_TOKEN not configured' }, { status: 500 });

    const sq = async (path: string) => {
      const r = await fetch(`https://connect.squareup.com${path}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}`, 'Square-Version': '2025-01-23' },
      });
      const j = await r.json().catch(() => ({}));
      return { status: r.status, body: j };
    };

    const out: any = { tokenLen: String(accessToken).length, tokenTail: String(accessToken).slice(-4) };

    if (payload?.listTeamMembers === true) {
      const tm = await sq('/v2/team-members?limit=100');
      out.teamMembers = {
        status: tm.status,
        errors: tm.body?.errors || null,
        list: (tm.body?.team_members || []).map((t: any) => ({
          id: t.id,
          name: [t.given_name, t.family_name].filter(Boolean).join(' '),
          status: t.status || null,
          is_owner: t.is_owner ?? null,
        })),
      };
    }

    const raw = String(payload?.paymentId || payload?.squareId || '');
    const paymentId = raw.split(':')[0];
    if (paymentId) {
      out.paymentId = paymentId;
      const pay = await sq(`/v2/payments/${paymentId}`);
      const p = pay?.body?.payment || null;
      out.payment = p ? {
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
      } : { status: pay.status, errors: pay.body?.errors || null };

      if (p?.team_member_id) {
        const tm = await sq(`/v2/team-members/${p.team_member_id}`);
        const t = tm?.body?.team_member;
        out.teamMember = t ? {
          id: t.id,
          given_name: t.given_name || null,
          family_name: t.family_name || null,
          full_name: [t.given_name, t.family_name].filter(Boolean).join(' ') || null,
        } : { status: tm.status, errors: tm.body?.errors || null };
      }
      if (p?.order_id) {
        const o = await sq(`/v2/orders/${p.order_id}`);
        const ord = o?.body?.order;
        out.order = ord ? {
          id: ord.id,
          created_by_team_member_id: ord.created_by_team_member_id || null,
          location_id: ord.location_id || null,
        } : { status: o.status, errors: o.body?.errors || null };
        // The PAYMENT carries no team_member_id on this account; the ORDER does.
        if (ord?.created_by_team_member_id) {
          const tm = await sq(`/v2/team-members/${ord.created_by_team_member_id}`);
          const t = tm?.body?.team_member;
          out.orderTeamMember = t ? {
            id: t.id,
            given_name: t.given_name || null,
            family_name: t.family_name || null,
            full_name: [t.given_name, t.family_name].filter(Boolean).join(' ') || null,
            status: t.status || null,
          } : { status: tm.status, errors: tm.body?.errors || null };
        }
      }
    }

    // The app's own driver names, so the match rule can be checked against reality.
    try {
      const r = await fetch(`${Deno.env.get('BASE44_API_URL') || 'https://api.base44.com'}/api/apps/68570f3cd01bfa2d2408a9d6/entities/AppUser?limit=200`, {
        headers: { 'x-api-key': String(Deno.env.get('BASE44_SERVICE_TOKEN') || Deno.env.get('BASE44_API_KEY') || '') },
      });
      const j = await r.json().catch(() => null);
      out.appUsersProbe = { status: r.status, count: Array.isArray(j) ? j.length : (j?.data?.length ?? null) };
    } catch { out.appUsersProbe = null; }

    return Response.json(out);
  } catch (err: any) {
    return Response.json({ error: String(err?.message || err) }, { status: 500 });
  }
});
