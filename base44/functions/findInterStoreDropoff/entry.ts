import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';

const containsISP = (value) => String(value || '').toLowerCase().includes('(isp)') || String(value || '').toLowerCase().includes('isp');
const containsISD = (value) => {
  const normalized = String(value || '').toLowerCase();
  return normalized.includes('interstore drop off') || normalized.includes('interstore dropoff') || normalized.includes('(isd)') || normalized.includes('isd');
};
const normalizeValue = (value) => String(value || '').trim().toLowerCase();
const tokenize = (value) => normalizeValue(value).split(/[^a-z0-9]+/).filter((token) => token.length >= 3);
const hasAddressSimilarity = (candidate, origin) => {
  const candidateValue = normalizeValue(candidate);
  const originValue = normalizeValue(origin);
  if (!candidateValue || !originValue) return false;
  if (candidateValue.includes(originValue) || originValue.includes(candidateValue)) return true;
  const originTokens = tokenize(originValue);
  if (originTokens.length === 0) return false;
  const sharedTokens = originTokens.filter((token) => candidateValue.includes(token));
  return sharedTokens.length >= Math.min(2, originTokens.length);
};

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();

    if (!user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { deliveryId } = await req.json();
    if (!deliveryId) {
      return Response.json({ error: 'deliveryId is required' }, { status: 400 });
    }

    const deliveryMatches = await base44.asServiceRole.entities.Delivery.filter({ id: deliveryId }, '-created_date', 1);
    const delivery = deliveryMatches?.[0] || null;

    if (!delivery) {
      return Response.json({ error: 'Delivery not found' }, { status: 404 });
    }

    const patientMatches = delivery.patient_id
      ? await base44.asServiceRole.entities.Patient.filter({ id: delivery.patient_id }, '-created_date', 1)
      : [];
    const patient = patientMatches?.[0] || null;

    const storeMatches = delivery.store_id
      ? await base44.asServiceRole.entities.Store.filter({ id: delivery.store_id }, '-created_date', 1)
      : [];
    const store = storeMatches?.[0] || null;

    // OWNER REPORT (Dec 4 2026): the driver completed an ISP at a Rexall and no
    // return prompt appeared. Two reasons: the client gate required isPickup
    // (false for an ISP), and this matcher only recognised the literal "isp"
    // substring, which "InterStore PickUp" does not contain. Recognise the record
    // the transfer flow actually creates: the ISP id prefix, its own label at the
    // start of the notes, or the explicit pickup stop type.
    const _notesLower = String(delivery.delivery_notes || '').trim().toLowerCase();
    const _idUpper = String(delivery.delivery_id || '').toUpperCase();
    const isInterStorePickup =
      _idUpper.startsWith('ISP') ||
      (_notesLower.startsWith('interstore') && _notesLower.includes('pick')) ||
      String(delivery._interstore_stop_type || '').toLowerCase() === 'pickup' ||
      containsISP(delivery.patient_name) ||
      containsISP(delivery.delivery_notes) ||
      containsISP(patient?.full_name) ||
      containsISP(patient?.address) ||
      containsISP(store?.name) ||
      containsISP(store?.address);

    if (!isInterStorePickup || !delivery.store_id) {
      return Response.json({ success: true, match: null, isInterStorePickup: false });
    }

    if (!store) {
      return Response.json({ success: true, match: null, isInterStorePickup: true });
    }

    const pickupMatches = delivery.puid
      ? await base44.asServiceRole.entities.Delivery.filter({ stop_id: delivery.puid }, '-created_date', 1)
      : [];
    const pickupDelivery = pickupMatches?.[0] || null;
    // The container the bags rode in names the store they return to. When the
    // pickup has no matching container (an interstore pickup created straight onto
    // the route), fall back to the pickup's own store: that IS the pharmacy the
    // driver loaded at and therefore the one the drop-off goes back to.
    const targetStoreId = pickupDelivery?.store_id || delivery.store_id;

    if (!targetStoreId) {
      return Response.json({ success: true, isInterStorePickup: true, match: null });
    }

    const targetStoreMatches = await base44.asServiceRole.entities.Store.filter({ id: targetStoreId }, '-created_date', 1);
    const targetStore = targetStoreMatches?.[0] || null;
    const originStoreAddress = targetStore?.address || '';
    const originStoreName = targetStore?.name || '';
    // OWNER REPORT (Dec 4 2026): no return prompt at a Rexall ISP. Besides the
    // client gate, this lookup could not resolve the drop-off target: the "(ISD)"
    // pseudo-patient is a real Patient row whose store_id does not always match the
    // Store row it represents (Callingwood's "(ISD)" row is filed under a different
    // store id than the Callingwood Store row), and an unpaged filter() returns one
    // capped page, so the row was never in the set and every ISP looked like it had
    // no match. Look the row up by its own name pattern and score it against the
    // store's name and address, preferring one also filed under the target store.
    let isdRows: any[] = await base44.asServiceRole.entities.Patient
      .filter({ full_name: { $regex: 'isd', $options: 'i' } }, 'created_date', 500, 0)
      .catch(() => []);
    if (!Array.isArray(isdRows) || isdRows.length === 0) {
      // Fallback for the regex form being rejected: page the store's own patients.
      isdRows = [];
      const PAGE = 200;
      for (let skip = 0; skip < 4000; skip += PAGE) {
        const batch = await base44.asServiceRole.entities.Patient.filter({ store_id: targetStoreId }, 'created_date', PAGE, skip).catch(() => []);
        if (!Array.isArray(batch) || batch.length === 0) break;
        isdRows = isdRows.concat(batch);
        if (batch.length < PAGE) break;
      }
    }
    const scored = (isdRows || [])
      .filter((item) => containsISD(item?.full_name) || containsISD(item?.address) || containsISD(item?.notes))
      .map((item) => {
        const nameHit = hasAddressSimilarity(item?.full_name, originStoreName) || hasAddressSimilarity(item?.notes, originStoreName);
        const addrHit =
          hasAddressSimilarity(item?.address, originStoreAddress) ||
          hasAddressSimilarity(item?.full_name, originStoreAddress) ||
          hasAddressSimilarity(item?.notes, originStoreAddress);
        return { item, score: (nameHit ? 4 : 0) + (addrHit ? 3 : 0) + (item?.store_id === targetStoreId ? 1 : 0), usable: nameHit || addrHit };
      })
      .filter((row) => row.usable)
      .sort((a, b) => b.score - a.score);
    const match = scored[0]?.item || null;

    return Response.json({
      success: true,
      isInterStorePickup: true,
      match: match ? {
        id: match.id,
        full_name: match.full_name,
        address: match.address,
        store_id: match.store_id,
        store_name: targetStore?.name || null,
        patient_id: match.patient_id
      } : null
    });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
});