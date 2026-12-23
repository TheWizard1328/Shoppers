import { createClientFromRequest } from 'npm:@base44/sdk@0.8.68';

/**
 * WHO PAID THE SWIPE — targeted backfill (owner request Dec 22 2026).
 *
 * "it is still showing Mathew as the collector, Should be Robert."
 *
 * A combined card swipe collects CODs that can belong to several drivers, so the
 * Square Balances page names the driver who actually RANG the payment next to the
 * transaction time. Square records that person on the ORDER (payment.team_member_id
 * is null on this account — verified live on payment 2264NWm2xwmNAo4kL2RlziMsZILZY,
 * whose order UNkYOFD8ufgfPobmdUXfy4pwfzRZY was created by team member
 * TM2SR1v2a4IF6QC4 = "Robert TAUBER"), so the order's creator is resolved to a name
 * and matched to one of our own drivers. Only a real driver is ever stamped: a
 * store login that matches nobody leaves the field empty and the page falls back to
 * the assigned driver.
 *
 * squareLedgerSync does the same thing in its heal pass for new swipes; this
 * function exists so an existing day can be repaired on demand.
 *
 *   POST { days: 3 }                  -> repair the last N days
 *   POST { deliveryIds: ["..."] }     -> repair exactly these deliveries
 */
Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const payload = await req.json().catch(() => ({}));
    const accessToken = Deno.env.get('SQUARE_ACCESS_TOKEN');
    if (!accessToken) return Response.json({ error: 'Square credentials not configured' }, { status: 500 });

    const days = Math.max(1, Math.min(14, Number(payload?.days || 3)));
    const since = new Date(Date.now() - days * 86400000).toISOString();

    const normPersonName = (v: any) => String(v || '').toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
    const personNamesMatch = (squareName: any, appName: any) => {
      const sq = normPersonName(squareName);
      const ap = normPersonName(appName);
      if (!sq || !ap) return false;
      if (sq === ap) return true;
      const sqFirst = sq.split(' ')[0];
      const apFirst = ap.split(' ')[0];
      return sqFirst.length >= 3 && apFirst.length >= 3 &&
        (sqFirst === apFirst || sqFirst.startsWith(apFirst) || apFirst.startsWith(sqFirst));
    };

    const sqGet = async (path: string) => {
      const r = await fetch(`https://connect.squareup.com${path}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}`, 'Square-Version': '2025-01-23' },
      });
      return await r.json().catch(() => ({}));
    };

    const users: any[] = await base44.asServiceRole.entities.AppUser.list('-updated_date', 500).catch(() => []) || [];
    const tmNameCache = new Map<string, string>();
    const payerCache = new Map<string, { name: string; id: string; teamMember: string | null } | null>();

    const resolvePayer = async (paymentId: string) => {
      if (!paymentId) return null;
      if (payerCache.has(paymentId)) return payerCache.get(paymentId) || null;
      let out: { name: string; id: string; teamMember: string | null } | null = null;
      try {
        const payJson = await sqGet(`/v2/payments/${paymentId}`);
        const payment = payJson?.payment || null;
        let tmId = String(payment?.team_member_id || '');
        if (!tmId && payment?.order_id) {
          const orderJson = await sqGet(`/v2/orders/${payment.order_id}`);
          tmId = String(orderJson?.order?.created_by_team_member_id || '');
        }
        let tmName = '';
        if (tmId) {
          tmName = tmNameCache.get(tmId) || '';
          if (!tmName) {
            const tmJson = await sqGet(`/v2/team-members/${tmId}`);
            const tm = tmJson?.team_member;
            tmName = [tm?.given_name, tm?.family_name].filter(Boolean).join(' ');
            if (tmName) tmNameCache.set(tmId, tmName);
          }
        }
        if (tmName) {
          const hit = (users || []).find((u: any) =>
            personNamesMatch(tmName, u?.user_name) || personNamesMatch(tmName, u?.full_name));
          if (hit?.id) out = { name: String(hit.user_name || hit.full_name || tmName), id: String(hit.id), teamMember: tmName };
          else out = { name: '', id: '', teamMember: tmName };
        }
      } catch { out = null; }
      payerCache.set(paymentId, out);
      return out;
    };

    // Which deliveries to look at.
    let deliveryIds: string[] = Array.isArray(payload?.deliveryIds) ? payload.deliveryIds.map(String) : [];
    const ledgerByDelivery = new Map<string, string>(); // delivery_id -> paymentId
    if (!deliveryIds.length) {
      const rows: any[] = await base44.asServiceRole.entities.SquareLedgerEntry
        .filter({ sale_class: 'cod_collection', occurred_at: { $gte: since } }, '-occurred_at', 500)
        .catch(() => []) || [];
      for (const e of rows) {
        if (!e?.delivery_id) continue;
        if (String(e?.status || '').toUpperCase() !== 'COMPLETED') continue;
        if (String(e?.tender_type || '').toUpperCase() === 'CASH') continue;
        if (!String(e?.card_brand || '')) continue;
        const did = String(e.delivery_id);
        const iso = String(e?.occurred_at || '');
        const paymentId = String(e?.square_id || '').split(':')[0] || '';
        const prev = ledgerByDelivery.get(did);
        if (!prev || (iso && iso < (ledgerByDelivery.get(`${did}::iso`) || ''))) {
          ledgerByDelivery.set(did, paymentId);
          ledgerByDelivery.set(`${did}::iso`, iso);
        }
      }
      deliveryIds = [...new Set([...ledgerByDelivery.keys()].filter((k) => !k.endsWith('::iso')))];
    }

    const report: any[] = [];
    for (const did of deliveryIds.slice(0, 80)) {
      const del: any = await base44.asServiceRole.entities.Delivery.get(did).catch(() => null);
      if (!del) { report.push({ delivery_id: did, skipped: 'not found' }); continue; }
      let paymentId = ledgerByDelivery.get(did) || '';
      if (!paymentId) {
        const rows: any[] = await base44.asServiceRole.entities.SquareLedgerEntry
          .filter({ delivery_id: did, sale_class: 'cod_collection' }, '-occurred_at', 5)
          .catch(() => []) || [];
        const first = (rows || []).find((e) => String(e?.card_brand || '') && String(e?.tender_type || '').toUpperCase() !== 'CASH');
        paymentId = String(first?.square_id || '').split(':')[0] || '';
      }
      if (String(del?.cod_paid_by_name || '') && !payload?.force) {
        report.push({ delivery_id: did, skipped: 'already stamped', name: del.cod_paid_by_name });
        continue;
      }
      if (!paymentId) { report.push({ delivery_id: did, skipped: 'no card payment on the ledger' }); continue; }
      const payer = await resolvePayer(paymentId);
      if (!payer) { report.push({ delivery_id: did, paymentId, skipped: 'payment not readable' }); continue; }
      if (!payer.id) { report.push({ delivery_id: did, paymentId, skipped: 'team member is not a driver', teamMember: payer.teamMember }); continue; }
      const ok = await base44.asServiceRole.entities.Delivery
        .update(did, { cod_paid_by_name: payer.name, cod_paid_by_id: payer.id })
        .then(() => true).catch((e: any) => String(e?.message || e));
      report.push({ delivery_id: did, paymentId, teamMember: payer.teamMember, stamped: ok === true ? payer.name : `failed: ${ok}`, assigned: del?.driver_name || null });
      await new Promise((r) => setTimeout(r, 40));
    }

    return Response.json({ success: true, days, checked: deliveryIds.length, report });
  } catch (err: any) {
    return Response.json({ error: String(err?.message || err) }, { status: 500 });
  }
});
