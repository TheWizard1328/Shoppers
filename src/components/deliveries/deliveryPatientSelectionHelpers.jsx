import { determineDeliveryAMPM, getStoreAssignedTimeSlot } from '../utils/ampmUtils';
import { getStatHoliday } from '../utils/statHolidayResolver';

const isSoleDriverUser = (currentUser) => {
  const roles = Array.isArray(currentUser?.app_roles) ? currentUser.app_roles : [];
  return roles.includes('driver') && !roles.includes('admin') && !roles.includes('dispatcher');
};

export const resolvePatientDriverAssignment = ({
  patient,
  patientStore,
  deliveryDate,
  drivers,
  allDeliveries,
  getDriverNameForStorage,
  currentUser,
  scheduledDriverMap = {},
  statHolidays = null
}) => {
  if (!patientStore || !deliveryDate || !drivers) {
    return { autoSelectedDriverId: '', autoSelectedDriverName: '', deliveryAMPM: determineDeliveryAMPM(patient) };
  }

  const selectedDate = new Date(`${deliveryDate}T00:00:00`);
  const dayOfWeek = selectedDate.getDay();
  // OWNER REPORT (Nov 8 2026): every new patient was landing on the PM pickup even
  // when the store only runs AM, or runs both and AM is still open. The patient's own
  // time window was outranking the store. The pickup a new stop attaches to is a
  // STORE decision: AM while the AM pickup is still available, PM only when AM is
  // gone/completed or the store has no AM assignment at all.
  const deliveryAMPM =
    getStoreAssignedTimeSlot(patientStore, deliveryDate, allDeliveries) ||
    determineDeliveryAMPM(patient) ||
    'AM';

  // Priority 1: Driver who already has a store pickup for this store on this date/slot
  const existingPickupDriverId = (() => {
    if (!allDeliveries || !patientStore?.id || !deliveryDate) return null;
    const pickup = allDeliveries.find((d) =>
      d &&
      !d.patient_id &&
      d.store_id === patientStore.id &&
      d.delivery_date === deliveryDate &&
      (d.ampm_deliveries || 'AM') === deliveryAMPM &&
      d.driver_id &&
      !['cancelled', 'failed'].includes(d.status)
    );
    return pickup?.driver_id || null;
  })();

  // Priority 2: DriverScheduleOverride (slot-agnostic — a single override covers all slots)
  // via the pre-built scheduledDriverMap. Falls back to slot-specific key then base storeId.
  const slotKey = `${patientStore.id}_${deliveryAMPM}`;
  const overrideDriverId =
    scheduledDriverMap[patientStore.id] ||
    scheduledDriverMap[slotKey] ||
    null;

  // Stat holiday: drivers always auto-select themselves; otherwise the store's
  // stat-holiday override driver is used when the Stats flag is set, and when it
  // is NOT set the driver is left blank so the user is prompted to pick one.
  const isStatHolidayDate = !!(statHolidays && getStatHoliday(deliveryDate, statHolidays));

  let driverId;
  if (isSoleDriverUser(currentUser)) {
    driverId = currentUser.id || currentUser.user_id || '';
  } else if (isStatHolidayDate) {
    if (patientStore.stat_holiday_enabled && patientStore.stat_holiday_driver_id) {
      driverId = patientStore.stat_holiday_driver_id;
    } else {
      driverId = ''; // no Stats flag — prompt user to select a driver
    }
  } else if (existingPickupDriverId) {
    driverId = existingPickupDriverId;
  } else if (overrideDriverId) {
    driverId = overrideDriverId;
  } else {
    // Priority 3: Store default driver for the correct AM/PM slot
    const fields = dayOfWeek === 6
      ? { am: 'saturday_am_driver_id', pm: 'saturday_pm_driver_id' }
      : dayOfWeek === 0
        ? { am: 'sunday_am_driver_id', pm: 'sunday_pm_driver_id' }
        : { am: 'weekday_am_driver_id', pm: 'weekday_pm_driver_id' };

    const preferredField = deliveryAMPM === 'PM' ? fields.pm : fields.am;
    const fallbackField = deliveryAMPM === 'PM' ? fields.am : fields.pm;
    driverId = patientStore[preferredField] || patientStore[fallbackField] || '';
  }

  // Store default driver fields hold either an AppUser id or a user_id, so the
  // name lookup has to accept both or the stop saves with a driver and no name.
  const driver = driverId
    ? drivers.find((item) => item && (item.id === driverId || item.user_id === driverId))
    : null;

  return {
    autoSelectedDriverId: driverId,
    autoSelectedDriverName: driver ? getDriverNameForStorage(driver) : '',
    deliveryAMPM
  };
};

export const buildSelectedPatientFormData = ({
  formData,
  patient,
  deliveryAMPM,
  autoSelectedDriverId,
  autoSelectedDriverName
}) => ({
  ...formData,
  patient_id: patient.id,
  patient_name: patient.full_name,
  patient_phone: patient.phone || '',
  unit_number: patient.unit_number || '',
  time_window_start: patient.time_window_start || patient.time_window_end ? patient.time_window_start || '' : '',
  time_window_end: patient.time_window_start || patient.time_window_end ? patient.time_window_end || '' : '',
  // Only use patient time window as fallback if the delivery has no stored times
  delivery_time_start: formData.delivery_time_start || patient.time_window_start || '',
  delivery_time_end: formData.delivery_time_end || patient.time_window_end || '',
  mailbox_ok: patient.mailbox_ok || false,
  call_upon_arrival: patient.call_upon_arrival || false,
  ring_bell: patient.ring_bell || false,
  dont_ring_bell: patient.dont_ring_bell || false,
  back_door: patient.back_door || false,
  signature_needed: patient.signature_needed || false,
  care_pros: patient.care_pros || false,
  cp_name: patient.cp_name || '',
  cp_envelopes: patient.cp_envelopes || 0,
  delivery_instructions: patient.notes || '',
  store_id: patient.store_id || '',
  ampm_deliveries: deliveryAMPM,
  driver_id: autoSelectedDriverId,
  driver_name: autoSelectedDriverName,
  recurring: patient.recurring || false,
  recurring_daily: patient.recurring_daily || false,
  recurring_weekly_mon: patient.recurring_weekly_mon || false,
  recurring_weekly_tue: patient.recurring_weekly_tue || false,
  recurring_weekly_wed: patient.recurring_weekly_wed || false,
  recurring_weekly_thu: patient.recurring_weekly_thu || false,
  recurring_weekly_fri: patient.recurring_weekly_fri || false,
  recurring_weekly_sat: patient.recurring_weekly_sat || false,
  recurring_weekly_sun: patient.recurring_weekly_sun || false,
  recurring_biweekly: patient.recurring_biweekly || false,
  recurring_weekly_x4: patient.recurring_weekly_x4 || false,
  recurring_monthly: patient.recurring_monthly || false,
  recurring_bimonthly: patient.recurring_bimonthly || false
});

export const buildDuplicatePatientDraft = ({
  patient,
  patients,
  deliveryDate,
  stores,
  drivers,
  allDeliveries,
  getDriverNameForStorage,
  formData,
  statHolidays = null
}) => {
  const fullPatient = patients.find((item) => item && item.id === patient.id) || patient;
  const patientStore = stores.find((store) => store && store.id === fullPatient.store_id);
  const patientWithEmpty = {
    ...fullPatient,
    patient_id: '',
    full_name: '',
    phone: '',
    phone_secondary: '',
    last_delivery_date: '',  // Clear so first-time delivery checkbox works
    delivery_history: [],
    // OWNER RULE (Dec 1 2026): a NEW patient file created while adding a delivery
    // is always active, never a copy of the source record's inactive status.
    status: 'active',
    _duplicateSource: true,
    _isNew: true
  };

  const { autoSelectedDriverId, autoSelectedDriverName } = resolvePatientDriverAssignment({
    patient,
    patientStore,
    deliveryDate,
    drivers,
    allDeliveries,
    getDriverNameForStorage,
    currentUser: formData._currentUser || null,
    scheduledDriverMap: formData._scheduledDriverMap || {},
    statHolidays: statHolidays || formData._statHolidays || null
  });

  return {
    patientWithEmpty,
    nextFormData: {
      ...formData,
      patient_id: '',
      patient_name: '',
      patient_phone: patient.phone || '',
      unit_number: patient.unit_number || '',
      time_window_start: patient.time_window_start || '',
      time_window_end: patient.time_window_end || '',
      mailbox_ok: patient.mailbox_ok || false,
      call_upon_arrival: patient.call_upon_arrival || false,
      ring_bell: patient.ring_bell || false,
      dont_ring_bell: patient.dont_ring_bell || false,
      back_door: patient.back_door || false,
      signature_needed: patient.signature_needed || false,
      delivery_instructions: patient.notes || '',
      store_id: patient.store_id || '',
      driver_id: autoSelectedDriverId,
      driver_name: autoSelectedDriverName,
      recurring: patient.recurring || false,
      recurring_daily: patient.recurring_daily || false,
      recurring_weekly_mon: patient.recurring_weekly_mon || false,
      recurring_weekly_tue: patient.recurring_weekly_tue || false,
      recurring_weekly_wed: patient.recurring_weekly_wed || false,
      recurring_weekly_thu: patient.recurring_weekly_thu || false,
      recurring_weekly_fri: patient.recurring_weekly_fri || false,
      recurring_weekly_sat: patient.recurring_weekly_sat || false,
      recurring_weekly_sun: patient.recurring_weekly_sun || false,
      recurring_biweekly: patient.recurring_biweekly || false,
      recurring_weekly_x4: patient.recurring_weekly_x4 || false,
      recurring_monthly: patient.recurring_monthly || false,
      recurring_bimonthly: patient.recurring_bimonthly || false
    },
    duplicateSelectedPatient: { ...patient, _duplicateSource: true }
  };
};

export const buildNewAddressPatientDraft = ({
  patient,
  patients,
  deliveryDate,
  stores,
  drivers,
  allDeliveries,
  getDriverNameForStorage,
  formData,
  shouldAutoFocusFields,
  statHolidays = null
}) => {
  const fullPatient = patients.find((item) => item && item.id === patient.id) || patient;
  const patientStore = stores.find((store) => store && store.id === fullPatient.store_id);

  const { autoSelectedDriverId, autoSelectedDriverName } = resolvePatientDriverAssignment({
    patient,
    patientStore,
    deliveryDate,
    drivers,
    allDeliveries,
    getDriverNameForStorage,
    currentUser: formData._currentUser || null,
    scheduledDriverMap: formData._scheduledDriverMap || {},
    statHolidays: statHolidays || formData._statHolidays || null
  });

  return {
    nextFormData: {
      ...formData,
      patient_id: '',
      patient_name: fullPatient.full_name || '',
      patient_phone: fullPatient.phone || '',
      unit_number: '',
      time_window_start: fullPatient.time_window_start || '',
      time_window_end: fullPatient.time_window_end || '',
      mailbox_ok: fullPatient.mailbox_ok || false,
      call_upon_arrival: fullPatient.call_upon_arrival || false,
      ring_bell: fullPatient.ring_bell || false,
      dont_ring_bell: fullPatient.dont_ring_bell || false,
      back_door: fullPatient.back_door || false,
      signature_needed: fullPatient.signature_needed || false,
      delivery_instructions: fullPatient.notes || '',
      store_id: fullPatient.store_id || '',
      driver_id: autoSelectedDriverId,
      driver_name: autoSelectedDriverName,
      recurring: fullPatient.recurring || false,
      recurring_daily: fullPatient.recurring_daily || false,
      recurring_weekly_mon: fullPatient.recurring_weekly_mon || false,
      recurring_weekly_tue: fullPatient.recurring_weekly_tue || false,
      recurring_weekly_wed: fullPatient.recurring_weekly_wed || false,
      recurring_weekly_thu: fullPatient.recurring_weekly_thu || false,
      recurring_weekly_fri: fullPatient.recurring_weekly_fri || false,
      recurring_weekly_sat: fullPatient.recurring_weekly_sat || false,
      recurring_weekly_sun: fullPatient.recurring_weekly_sun || false,
      recurring_biweekly: fullPatient.recurring_biweekly || false,
      recurring_weekly_x4: fullPatient.recurring_weekly_x4 || false,
      recurring_monthly: fullPatient.recurring_monthly || false,
      recurring_bimonthly: fullPatient.recurring_bimonthly || false
    },
    patientWithoutAddress: {
      ...fullPatient,
      patient_id: '',
      address: '',
      unit_number: '',
      latitude: null,
      longitude: null,
      last_delivery_date: '',  // Clear so first-time delivery checkbox works
      delivery_history: [],
      distance_from_store: null,
      // OWNER RULE (Dec 1 2026): "if the patient is inactive and we change the
      // address upon adding the delivery, the new status must be active instead
      // of inactive like the previous file was." The new file is a live patient.
      status: 'active',
      _newAddressSource: true,
      _isNew: true,
      _focusAddress: shouldAutoFocusFields
    }
  };
};