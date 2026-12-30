/**
 * The store's own "<Store> Return" patient record — the patient every return
 * stop is filed against. Extracted from stopCardReturnActions (Dec 29 2026) so
 * the failed-delivery panel's Return opens the same record instead of filing a
 * return against the failed delivery's patient.
 *
 * OWNER FIX (Nov 30 2026, moved here): Return must behave like Retry — never
 * die silently. The record was looked up in the loaded patient window only, so
 * when it was missing the button did nothing. Now: local list -> server read ->
 * create the record if it truly is absent.
 */
import { base44 } from '@/api/base44Client';
import { toast } from 'sonner';

export async function resolveStoreReturnPatient({ store, storeId, patients }) {
  const resolvedStoreId = storeId || store?.id;
  const returnPatientName = `${String(store?.name || '').replace(/-/g, ' ')} Return`;
  const local = (patients || []).find((p) => p && p.full_name === returnPatientName && p.store_id === resolvedStoreId);
  if (local) return local;
  try {
    const rows = await base44.entities.Patient.filter({ full_name: returnPatientName, store_id: resolvedStoreId }, '-created_date', 5);
    const server = (rows || []).find((p) => p && p.store_id === resolvedStoreId);
    if (server) return server;
  } catch (err) {
    console.warn('[Return] return-patient server read failed:', err?.message || err);
  }
  try {
    const created = await base44.entities.Patient.create({
      full_name: returnPatientName,
      store_id: resolvedStoreId,
      address: store?.address || 'N/A',
      ...(store?.phone ? { phone: store.phone } : {}),
      ...(store?.city_id ? { city_id: store.city_id } : {})
    });
    if (created?.id) {
      toast.success(`Created the ${returnPatientName} stop record`);
      return created;
    }
  } catch (err) {
    console.error('[Return] return-patient create failed:', err?.message || err);
  }
  return null;
}
