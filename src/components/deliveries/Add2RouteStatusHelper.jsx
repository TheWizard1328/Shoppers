import { isInterStoreDelivery } from '../utils/interStoreDisplayName';
import { isFirstDeliveryPatient } from '@/components/utils/patientHistoryUtils';
import { resolveNewDeliveryStageStatus } from '../utils/dmrDelivery';

export const shouldUseImmediateAddToRouteStage = ({ openMode, delivery, stagedDeliveries, formData }) => {
  return openMode === 'add_to_route' && !delivery && (stagedDeliveries?.length || 0) === 0 && !!formData?.patient_id && !!formData?.store_id && !!formData?.delivery_date;
};

export const buildImmediateAddToRouteStage = ({ formData, selectedPatient, stores, allDeliveries }) => {
  const store = (stores || []).find((item) => item && item.id === formData.store_id);
  // ISP/ISD deliveries (patient or non-patient) must always be in_transit
  const isInterStore = !!(formData?._interstore_source_id) || isInterStoreDelivery(formData?.delivery_id);
  // DMR deliveries are always in_transit when created (owner rule, Dec 23 2026).
  const stagedStatus = resolveNewDeliveryStageStatus({ isInterStore, formData, patient: selectedPatient });
  // Check first_delivery: prefer patient's delivery_history array, fall back to allDeliveries check
  const isFirstFromHistory = selectedPatient ? isFirstDeliveryPatient(selectedPatient) : null;
  const isFirstFromDeliveries = !((allDeliveries || []).some((delivery) => delivery && delivery.patient_id === formData.patient_id && delivery.status === 'completed'));
  // Record-identity guard — see buildPatientStagedDelivery. A draft that edited
  // a pending stop carries that record's id/status; a new staged stop must not.
  const {
    id: _leakedId,
    _wasEdited: _leakedWasEdited,
    isNextDelivery: _leakedNextFlag,
    arrival_time: _leakedArrival,
    actual_delivery_time: _leakedActualTime,
    tracking_number: _leakedTrackingNumber,
    stop_id: _leakedStopId,
    ...draftWithoutRecordIdentity
  } = formData || {};
  return {
    ...draftWithoutRecordIdentity,
    status: stagedStatus,
    _tempId: `temp-${Date.now()}`,
    patient_name: formData.patient_name || selectedPatient?.full_name || '',
    patient_phone: formData.patient_phone || selectedPatient?.phone || '',
    delivery_address: selectedPatient?.address || '',
    unit_number: formData.unit_number || selectedPatient?.unit_number || '',
    store_name: store?.name || '',
    store_abbreviation: store?.abbreviation || '',
    cod_total_amount_required: formData.cod_total_amount_required > 0 ? formData.cod_total_amount_required / 100 : 0,
    // OWNER BUG (Nov 13 2026): isFirstDeliveryPatient() only says "no history
    // recorded", and repeats whose patient record was never backfilled have no
    // history either — so every such stop was stamped first_delivery: true and
    // showed the N badge. Require BOTH sources to agree the patient is new
    // before stamping the flag.
    first_delivery: (isFirstFromHistory === null ? true : isFirstFromHistory) && isFirstFromDeliveries
  };
};

export const getAddButtonStatus = ({ formData }) => {
  return formData?.status === 'in_transit' ? 'in_transit' : 'staged';
};
