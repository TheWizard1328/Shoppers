/* global Deno */
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.23';

const randomBetween = (min, max) => Math.random() * (max - min) + min;
const randomInt = (min, max) => Math.floor(randomBetween(min, max + 1));
const pick = (items) => items[Math.floor(Math.random() * items.length)];
const addDays = (date, days) => {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
};
const formatDate = (date) => date.toISOString().split('T')[0];
const toRadians = (degrees) => degrees * (Math.PI / 180);
const normalizeAddress = (value = '') => value.toLowerCase().replace(/\s+/g, ' ').replace(/[.,]/g, '').trim();
const getDistanceKm = (lat1, lon1, lat2, lon2) => {
  const earthRadiusKm = 6371;
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Number((earthRadiusKm * c).toFixed(2));
};
const offsetCoordinates = (latitude, longitude, distanceKm, angleDegrees) => {
  const earthRadiusKm = 6371;
  const bearing = toRadians(angleDegrees);
  const latRad = toRadians(latitude);
  const lonRad = toRadians(longitude);
  const angularDistance = distanceKm / earthRadiusKm;

  const newLat = Math.asin(
    Math.sin(latRad) * Math.cos(angularDistance) +
    Math.cos(latRad) * Math.sin(angularDistance) * Math.cos(bearing)
  );

  const newLon = lonRad + Math.atan2(
    Math.sin(bearing) * Math.sin(angularDistance) * Math.cos(latRad),
    Math.cos(angularDistance) - Math.sin(latRad) * Math.sin(newLat)
  );

  return {
    latitude: Number((newLat * 180 / Math.PI).toFixed(6)),
    longitude: Number((newLon * 180 / Math.PI).toFixed(6))
  };
};

const firstNames = ['Emma', 'Noah', 'Olivia', 'Liam', 'Sophia', 'Mason', 'Ava', 'Ethan', 'Mia', 'Lucas', 'Amelia', 'Logan'];
const lastNames = ['Johnson', 'Smith', 'Brown', 'Taylor', 'Wilson', 'Martin', 'Lee', 'Clark', 'Young', 'Hall', 'Allen', 'King'];
const streetNames = ['Maple', 'Oak', 'Cedar', 'Pine', 'Spruce', 'River', 'Lake', 'Hill', 'Park', 'Elm', 'Sunset', 'Meadow'];
const streetTypes = ['Street', 'Avenue', 'Road', 'Drive', 'Boulevard', 'Lane', 'Court'];
const notes = ['Leave at front desk', 'Ring bell twice', 'Call on arrival', 'Side entrance', 'Fragile package', 'Mailbox OK'];
const pickupNotes = ['Completed pickup', 'After-hours pickup completed', 'Store pickup finished'];
const failureNotes = ['Patient not home', 'Address issue', 'Delivery delayed'];
const returnNotes = ['Returned to store', 'Retry required', 'Customer requested return'];
const pharmacyPrefixes = ['Summit', 'Riverbend', 'Maple Leaf', 'Northgate', 'Cedar', 'Evergreen', 'Prairie', 'Vista', 'Harbour', 'Sunrise'];
const pharmacySuffixes = ['Pharmacy', 'Care Pharmacy', 'Drugs', 'Rx Centre', 'Health Pharmacy'];
const storeColors = ['#2563eb', '#16a34a', '#dc2626', '#7c3aed', '#ea580c'];
const routeStatuses = ['completed', 'failed', 'cancelled'];
const todayStatuses = ['completed', 'failed', 'en_route', 'in_transit', 'pending'];
const followUpStatuses = ['retry', 'return'];
const randomTime = (hour, minute = 0) => `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
const buildDateTime = (date, time) => `${formatDate(date)}T${time}:00`;
const hoursToMinutes = (time) => {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
};
const minutesToTime = (minutes) => {
  const safeMinutes = Math.max(0, minutes);
  const hours = Math.floor(safeMinutes / 60);
  const mins = safeMinutes % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
};
const addMinutes = (time, amount) => minutesToTime(hoursToMinutes(time) + amount);
const createFakePharmacyName = (usedNames) => {
  let name = '';
  while (!name || usedNames.has(name)) {
    name = `${pick(pharmacyPrefixes)} ${pick(pharmacySuffixes)}`;
  }
  usedNames.add(name);
  return name;
};

const generateAlphaNumericId = (existingIds = [], length = 5) => {
  const characters = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const maxAttempts = 100;
  const existingSet = new Set(existingIds.map((id) => String(id).trim()));

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let newId = '';
    for (let index = 0; index < length; index += 1) {
      newId += characters.charAt(Math.floor(Math.random() * characters.length));
    }
    if (!existingSet.has(newId)) {
      return newId;
    }
  }

  const timestamp = Date.now().toString(36).slice(-length);
  return timestamp.padStart(length, characters.charAt(0));
};

const generatePatientId = (existingIds = []) => generateAlphaNumericId(existingIds, 5);
const generateStopId = (existingIds = []) => generateAlphaNumericId(existingIds, 3);

/**
 * LOCAL ADDRESS BUILDER (owner request Dec 22 2026).
 *
 * The old builder asked an LLM for one real address PER PATIENT (with internet
 * context) — a 3-to-12 store demo would have spent hundreds of integration
 * credits and taken minutes. A demo only needs plausible addresses in the demo
 * city, so they are generated locally: a random street number on a random street
 * name in the city, with coordinates scattered around the store.
 */
const buildLocalAddress = (store, cityName) => {
  const distance = randomBetween(0.3, 12);
  const coords = offsetCoordinates(store.latitude, store.longitude, distance, randomBetween(0, 360));
  const street = `${randomInt(100, 9999)} ${pick(streetNames)} ${pick(streetTypes)}`;
  return {
    address: cityName ? `${street}, ${cityName}` : street,
    latitude: coords.latitude,
    longitude: coords.longitude,
    distance_from_store: Number(distance.toFixed(2))
  };
};

/** Plausible home address for a demo driver, scattered around the city centre. */
const buildHomeAddress = (latitude, longitude, cityName) => {
  const distance = randomBetween(2, 11);
  const coords = offsetCoordinates(latitude, longitude, distance, randomBetween(0, 360));
  const street = `${randomInt(100, 9999)} ${pick(streetNames)} ${pick(streetTypes)}`;
  return {
    address: cityName ? `${street}, ${cityName}` : street,
    latitude: coords.latitude,
    longitude: coords.longitude,
    distance_km: Number(distance.toFixed(2))
  };
};

/** Create rows in bounded parallel batches — 500 sequential awaits is a timeout. */
/**
 * Clear EVERY demo row, whoever created it, in pages until the table is empty.
 *
 * OWNER REPORT (Dec 23 2026: "regardless of which button I click the visible data at
 * the top should reflect the current generated data and clear the other data").
 * The old clear filtered by created_by = the signed-in email, but backend writes use the
 * service account, so that filter matched NOTHING and every run piled another dataset on
 * top of the last (DemoPatient held 1,513 rows, and 12 realistic-week stores sat beside 4
 * city stores). Deleting a page then re-reading from skip 0 stays correct however many
 * rows exist.
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const clearAllRows = async (entity, batchSize = 10, maxRounds = 80) => {
  // Deletes every row in the table (any creator), then READS IT BACK. A delete that
  // the rate limiter or a transient error dropped is retried on the next round, so
  // "cleared" means the table really is empty, not "we sent the deletes".
  let removed = 0;
  for (let round = 0; round < maxRounds; round += 1) {
    const page = await entity.filter({}, 'created_date', 500, 0).catch(() => null);
    if (page === null) { await sleep(400); continue; }
    if (page.length === 0) return { removed, left: 0 };
    let ok = 0;
    for (let index = 0; index < page.length; index += batchSize) {
      const chunk = page.slice(index, index + batchSize);
      const results = await Promise.all(chunk.map(async (row) => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try { await entity.delete(row.id); return true; } catch (error) {
            const status = Number(error?.status || error?.response?.status);
            if (status === 404) return true; // already gone
            await sleep(250 * (attempt + 1));
          }
        }
        return false;
      }));
      ok += results.filter(Boolean).length;
    }
    removed += ok;
    if (ok === 0) await sleep(800);
  }
  const left = (await entity.filter({}, 'created_date', 500, 0).catch(() => [])).length;
  return { removed, left };
};

const createInBatches = async (entity, rows, batchSize = 20) => {
  const created = [];
  for (let index = 0; index < rows.length; index += batchSize) {
    const slice = rows.slice(index, index + batchSize);
    const results = await Promise.all(slice.map((row) => entity.create(row).catch(() => null)));
    results.forEach((row) => { if (row) created.push(row); });
  }
  return created;
};

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();

    if (!user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();
    // ── DEMO CITY (owner request Dec 22 2026) ────────────────────────────────
    // "I would like to Ask for a Demo City instead of a Demo Store Address, then
    // have it generate a random (3 to 12) number of Store addresses around the city
    // and a random number of drivers based on the number of Stores with random Home
    // addresses." The city is the centre; everything else is scattered around it.
    const cityName = String(body.city_name || body.city || '').trim();
    const cityId = body.city_id || null;
    const provinceState = body.province_state || null;
    const latitude = Number(body.latitude);
    const longitude = Number(body.longitude);
    const shouldClearExisting = body.shouldClearExisting !== false;

    if (!cityName && !body.address) {
      return Response.json({ error: 'A demo city is required' }, { status: 400 });
    }
    if (Number.isNaN(latitude) || Number.isNaN(longitude)) {
      return Response.json({ error: 'The demo city has no centre coordinates' }, { status: 400 });
    }

    const settings = await base44.asServiceRole.entities.DemoSettings.filter({ user_id: user.id });

    // One dataset at a time: the other generator's rows (and any older run) go first,
    // so the dialog's summary always describes exactly what was just generated.
    let cleared = 0;
    const clearLeftovers = {};
    if (shouldClearExisting) {
      for (const name of ['DemoRoute', 'DemoPatient', 'DemoAppUser', 'DemoStore', 'DemoCompany']) {
        const result = await clearAllRows(base44.asServiceRole.entities[name]);
        cleared += result.removed;
        if (result.left > 0) clearLeftovers[name] = result.left;
      }
    }
    const existingPatientIds = [];
    const existingStopIds = [];

    // ── THE DEMO COMPANY (owner report Dec 23 2026) ─────────────────────────
    // "I see it is showing up as RGistics data because likely the Demo Data has no
    // Company ID's. We need to make sure that the Demo Data uses a Demo Company ID
    // to separate it from the company data that is already in the system."
    // One company row per dataset, and every store, driver, dispatcher and stop
    // below is stamped with its id, so no real company can claim the demo's work.
    const demoCompany = await base44.asServiceRole.entities.DemoCompany.create({
      name: cityName ? `Demo Company — ${cityName}` : 'Demo Company',
      status: 'active',
      store_ids: [],
      is_demo: true
    });
    const demoCompanyId = demoCompany.id;

    const today = new Date();

    // ── STORES: a random 3 to 12 spread around the city centre ───────────────
    const storeCount = randomInt(3, 12);
    const usedPharmacyNames = new Set();
    const stores = [];

    for (let index = 0; index < storeCount; index += 1) {
      // Even angular spread with jitter so the stores ring the city instead of
      // piling onto one side, 1.5 - 11 km out (city scale, not province scale).
      const angle = (360 / storeCount) * index + randomBetween(-16, 16);
      const distance = randomBetween(1.5, 11);
      const storeCoords = offsetCoordinates(latitude, longitude, distance, angle);
      const storeName = createFakePharmacyName(usedPharmacyNames);
      const abbreviation = storeName
        .split(' ')
        .map((part) => part[0])
        .join('')
        .slice(0, 2)
        .toUpperCase();
      const storeAddress = cityName
        ? `${randomInt(100, 9999)} ${pick(streetNames)} ${pick(streetTypes)}, ${cityName}`
        : `${randomInt(100, 9999)} ${pick(streetNames)} ${pick(streetTypes)}`;

      const store = await base44.asServiceRole.entities.DemoStore.create({
        name: storeName,
        abbreviation,
        address: storeAddress,
        phone: `(780) 555-${String(1000 + index).padStart(4, '0')}`,
        latitude: storeCoords.latitude,
        longitude: storeCoords.longitude,
        city_id: cityId,
        status: 'active',
        color: storeColors[index % storeColors.length],
        company_id: demoCompanyId,
        is_demo: true
      });

      stores.push(store);
    }

    // The demo company owns these stores both ways — its own store_ids list and each
    // store's company_id — which is how companyScope resolves the demo store set.
    try {
      await base44.asServiceRole.entities.DemoCompany.update(demoCompanyId, {
        store_ids: stores.map((store) => store.id)
      });
    } catch (_) { /* the per-store stamp alone still scopes the demo */ }

    // ── THE DEMO ADMIN (the signed-in user) ─────────────────────────────────
    const adminHome = buildHomeAddress(latitude, longitude, cityName);
    // OWNER-FIRST ROUTES (Dec 22 2026): the dashboard opens on the signed-in user's
    // own driver record, so the demo admin is given every other store — otherwise the
    // owner signs into demo mode and sees an empty route while every stop belongs to
    // demo-driver-N.
    const adminStoreIds = stores.filter((_, index) => index % 2 === 0).map((store) => store.id);
    const adminDemoUser = await base44.asServiceRole.entities.DemoAppUser.create({
      user_id: user.id,
      user_name: user.full_name || 'Demo Admin',
      app_roles: ['admin', 'driver'],
      phone: '(780) 555-0000',
      city_id: cityId,
      city_ids: cityId ? [cityId] : [],
      store_ids: adminStoreIds.length ? adminStoreIds : stores.map((store) => store.id),
      status: 'active',
      driver_status: 'on_duty',
      location_tracking_enabled: true,
      current_latitude: adminHome.latitude,
      current_longitude: adminHome.longitude,
      home_latitude: adminHome.latitude,
      home_longitude: adminHome.longitude,
      location_updated_at: new Date().toISOString(),
      sort_order: 0,
      company_id: demoCompanyId,
      is_demo: true
    });

    // ── DISPATCHERS: one per store, each based near its own store ────────────
    const demoDispatchers = [];
    for (let index = 0; index < stores.length; index += 1) {
      const store = stores[index];
      const dispatcherHome = buildHomeAddress(store.latitude, store.longitude, cityName);
      const dispatcherName = `${pick(firstNames)} ${pick(lastNames)}`;
      const dispatcher = await base44.asServiceRole.entities.DemoAppUser.create({
        user_id: `demo-dispatcher-${index + 1}`,
        user_name: dispatcherName,
        app_roles: ['dispatcher'],
        phone: `(780) 555-${String(randomInt(1000, 9999)).padStart(4, '0')}`,
        city_id: cityId,
        city_ids: cityId ? [cityId] : [],
        store_ids: [store.id],
        status: 'active',
        driver_status: 'online',
        location_tracking_enabled: false,
        current_latitude: dispatcherHome.latitude,
        current_longitude: dispatcherHome.longitude,
        home_latitude: dispatcherHome.latitude,
        home_longitude: dispatcherHome.longitude,
        location_updated_at: new Date().toISOString(),
        sort_order: index + 1,
        company_id: demoCompanyId,
        is_demo: true
      });
      demoDispatchers.push(dispatcher);
    }

    // ── DRIVERS: a random count that follows the store count ────────────────
    // Roughly one driver per 2-3 stores with jitter, never more drivers than
    // stores and never zero, so a 3-store demo has 1-2 drivers and a 12-store demo
    // has 4-6 — each with a random home address around the city.
    const driverCount = Math.max(1, Math.min(stores.length, Math.min(6, Math.round(storeCount * randomBetween(0.3, 0.55)))));
    const demoDrivers = [];
    const driverReport = [];
    for (let index = 0; index < driverCount; index += 1) {
      // Give each driver a contiguous block of stores so routes stay realistic.
      const assignedStores = stores.filter((_, storeIndex) => storeIndex % driverCount === index);
      const baseStore = assignedStores[0] || stores[0];
      const driverHome = buildHomeAddress(latitude, longitude, cityName);
      const driverName = `${pick(firstNames)} ${pick(lastNames)}`;
      const demoDriver = await base44.asServiceRole.entities.DemoAppUser.create({
        user_id: `demo-driver-${index + 1}`,
        user_name: driverName,
        app_roles: ['driver'],
        phone: `(780) 555-${String(randomInt(1000, 9999)).padStart(4, '0')}`,
        city_id: cityId,
        city_ids: cityId ? [cityId] : [],
        store_ids: (assignedStores.length ? assignedStores : [baseStore]).map((store) => store.id),
        status: 'active',
        driver_status: 'on_duty',
        location_tracking_enabled: true,
        current_latitude: driverHome.latitude,
        current_longitude: driverHome.longitude,
        home_latitude: driverHome.latitude,
        home_longitude: driverHome.longitude,
        location_updated_at: new Date().toISOString(),
        sort_order: demoDispatchers.length + index + 1,
        company_id: demoCompanyId,
        is_demo: true
      });
      demoDrivers.push(demoDriver);
      driverReport.push({ name: driverName, home_address: driverHome.address, stores: (demoDriver.store_ids || []).length });
    }

    // ── PATIENTS: a fixed budget spread across the stores ───────────────────
    // A 12-store demo must still finish, so the total stays near 150 patients
    // (6-40 each) instead of 50 per store.
    // Stores are different sizes: weights from 0.4x to 1.8x of an even share, so a demo
    // has a busy flagship and a quiet corner store instead of N identical stores.
    const weights = stores.map(() => randomBetween(0.4, 1.8));
    const weightSum = weights.reduce((sum, w) => sum + w, 0);
    const patientCounts = weights.map((w) => Math.max(5, Math.round((150 * w) / weightSum)));
    const patients = [];
    const patientRows = [];
    for (let storeIndex = 0; storeIndex < stores.length; storeIndex += 1) {
      const store = stores[storeIndex];
      for (let index = 0; index < patientCounts[storeIndex]; index += 1) {
        const fullName = `${pick(firstNames)} ${pick(lastNames)}`;
        const address = buildLocalAddress(store, cityName);
        const patientId = generatePatientId(existingPatientIds);
        existingPatientIds.push(patientId);
        patientRows.push({
          store_id: store.id,
          dispatcher_id: demoDispatchers[storeIndex]?.user_id || '',
          full_name: fullName,
          patient_id: patientId,
          address: address.address,
          phone: `(780) 555-${String(randomInt(1000, 9999)).padStart(4, '0')}`,
          notes: pick(notes),
          latitude: address.latitude,
          longitude: address.longitude,
          distance_from_store: address.distance_from_store,
          status: 'active',
          mailbox_ok: Math.random() > 0.5,
          call_upon_arrival: Math.random() > 0.6,
          ring_bell: Math.random() > 0.2,
          dont_ring_bell: false,
          back_door: Math.random() > 0.8,
          time_window_start: pick(['09:00', '10:00', '11:00', '13:00']),
          time_window_end: pick(['12:00', '14:00', '16:00', '18:00']),
          is_demo: true
        });
      }
    }
    const createdPatients = await createInBatches(base44.asServiceRole.entities.DemoPatient, patientRows, 20);
    patients.push(...createdPatients);

    // ── ROUTES: the last few days, built in memory then written in batches ───
    const daysBack = randomInt(2, 4);
    const routeRows = [];
    // company_id is AUTHORITATIVE in filterDeliveriesByCompanyScope, so every stop
    // (cycling markers included — they have no store) is stamped with the demo company.
    const pushRoute = (row) => routeRows.push({ ...row, created_by_app_user_id: user.id, company_id: demoCompanyId, is_demo: true });

    for (let dayOffset = daysBack - 1; dayOffset >= 0; dayOffset -= 1) {
      const routeDate = addDays(today, -dayOffset);
      const date = formatDate(routeDate);

      for (let storeIndex = 0; storeIndex < stores.length; storeIndex += 1) {
        const store = stores[storeIndex];
        const storePatients = patients.filter((patient) => patient.store_id === store.id);
        if (storePatients.length === 0) continue;
        const patientsForDay = [...storePatients]
          .sort(() => Math.random() - 0.5)
          .slice(0, randomInt(3, Math.min(8, storePatients.length)));
        const routeDrivers = [adminDemoUser, ...demoDrivers];
        const availableDrivers = routeDrivers.filter((driver) => (driver.store_ids || []).includes(store.id));
        const assignedDrivers = availableDrivers.length > 0 ? availableDrivers : routeDrivers;
        const driverBuckets = new Map();
        assignedDrivers.forEach((driver) => driverBuckets.set(driver.user_id, []));
        patientsForDay.forEach((patient, index) => {
          const driver = assignedDrivers[index % assignedDrivers.length];
          driverBuckets.get(driver.user_id).push(patient);
        });

        for (const driver of assignedDrivers) {
          const assignedPatients = driverBuckets.get(driver.user_id) || [];
          if (assignedPatients.length === 0) continue;

          const timeSlots = [
            { label: 'AM', start: randomTime(10, 0), trackingBase: 20 },
            { label: 'PM', start: randomTime(16, 0), trackingBase: 60 }
          ];

          for (const timeSlot of timeSlots) {
            const pickupStatus = dayOffset === 0 ? (timeSlot.label === 'AM' ? 'completed' : 'en_route') : pick(['completed', 'completed', 'cancelled']);
            const pickupActualTime = pickupStatus === 'completed' ? buildDateTime(routeDate, addMinutes(timeSlot.start, randomInt(5, 20))) : '';
            const pickupStopId = generateStopId(existingStopIds);
            existingStopIds.push(pickupStopId);

            pushRoute({
              delivery_id: `DEMO-PICKUP-${store.id}-${driver.user_id}-${date}-${timeSlot.label}`,
              patient_id: '',
              driver_id: driver.user_id,
              driver_name: driver.user_name,
              delivery_date: date,
              delivery_time_start: timeSlot.start,
              delivery_time_end: addMinutes(timeSlot.start, 30),
              delivery_time_eta: timeSlot.start,
              actual_delivery_time: pickupActualTime,
              status: pickupStatus,
              store_id: store.id,
              tracking_number: String(timeSlot.trackingBase),
              stop_order: timeSlot.label === 'AM' ? 1 : assignedPatients.length + 3,
              stop_id: pickupStopId,
              delivery_notes: pick(pickupNotes),
              delivery_instructions: 'Store pickup',
              ampm_deliveries: timeSlot.label,
              extra_time: 5
            });

            if (pickupStatus === 'cancelled') continue;

            let lastCompletedMinutes = hoursToMinutes(addMinutes(timeSlot.start, 20));
            const slotPatients = assignedPatients.filter((_, patientIndex) => patientIndex % 2 === (timeSlot.label === 'AM' ? 0 : 1));

            for (let index = 0; index < slotPatients.length; index += 1) {
              const patient = slotPatients[index];
              const stopOrder = index + 2 + (timeSlot.label === 'PM' ? slotPatients.length + 1 : 0);
              const windowStart = patient.time_window_start || addMinutes(timeSlot.start, 30 + index * 25);
              const windowEnd = patient.time_window_end || addMinutes(windowStart, 120);
              const trackingNumber = String(timeSlot.trackingBase + stopOrder).padStart(2, '0');
              const isToday = dayOffset === 0;
              const status = isToday ? pick(todayStatuses) : pick(routeStatuses);
              const actualTime = status === 'completed' || status === 'failed' || status === 'cancelled'
                ? buildDateTime(routeDate, minutesToTime(lastCompletedMinutes + randomInt(12, 28)))
                : '';
              if (actualTime) {
                lastCompletedMinutes = hoursToMinutes(actualTime.split('T')[1].slice(0, 5));
              }

              const deliveryStopId = generateStopId(existingStopIds);
              existingStopIds.push(deliveryStopId);

              pushRoute({
                delivery_id: `DEMO-ROUTE-${store.id}-${driver.user_id}-${date}-${timeSlot.label}-${index + 1}`,
                patient_id: patient.id,
                driver_id: driver.user_id,
                driver_name: driver.user_name,
                delivery_date: date,
                delivery_time_start: windowStart,
                delivery_time_end: windowEnd,
                delivery_time_eta: status === 'pending' ? windowStart : addMinutes(windowStart, randomInt(0, 20)),
                actual_delivery_time: actualTime,
                status,
                store_id: store.id,
                tracking_number: trackingNumber,
                stop_order: stopOrder,
                stop_id: deliveryStopId,
                puid: pickupStopId,
                delivery_notes: status === 'failed' ? pick(failureNotes) : patient.notes || '',
                delivery_instructions: patient.notes || '',
                ampm_deliveries: timeSlot.label,
                extra_time: 5
              });

              if (status === 'failed') {
                const followUp = pick(followUpStatuses);
                const followUpStopId = generateStopId(existingStopIds);
                existingStopIds.push(followUpStopId);
                pushRoute({
                  delivery_id: `DEMO-ROUTE-${store.id}-${driver.user_id}-${date}-${timeSlot.label}-${index + 1}-${followUp.toUpperCase()}`,
                  patient_id: patient.id,
                  driver_id: driver.user_id,
                  driver_name: driver.user_name,
                  delivery_date: followUp === 'retry' ? formatDate(addDays(routeDate, 1)) : date,
                  delivery_time_start: followUp === 'retry' ? addMinutes(windowStart, 60) : windowStart,
                  delivery_time_end: followUp === 'retry' ? addMinutes(windowEnd, 60) : windowEnd,
                  delivery_time_eta: followUp === 'retry' ? addMinutes(windowStart, 60) : windowStart,
                  actual_delivery_time: followUp === 'return' ? buildDateTime(routeDate, addMinutes(windowStart, 45)) : '',
                  status: followUp === 'retry' ? 'pending' : 'cancelled',
                  store_id: store.id,
                  tracking_number: `${trackingNumber}${followUp === 'retry' ? 'R' : 'T'}`,
                  stop_order: stopOrder + 100,
                  stop_id: followUpStopId,
                  puid: pickupStopId,
                  delivery_notes: followUp === 'retry' ? 'Retry scheduled after failed delivery' : 'Returned to store after failed delivery',
                  delivery_instructions: patient.notes || '',
                  ampm_deliveries: timeSlot.label,
                  extra_time: 5
                });
              }
            }
          }
        }
      }
    }

    const createdRoutes = await createInBatches(base44.asServiceRole.entities.DemoRoute, routeRows, 25);

    // demo_store_id stays NULL so every generated store is part of the demo (the
    // dialog and the clear pass treat a null id as "all demo stores").
    if (settings.length > 0) {
      await base44.asServiceRole.entities.DemoSettings.update(settings[0].id, {
        is_demo_mode_active: true,
        demo_store_id: null
      });
    } else {
      await base44.asServiceRole.entities.DemoSettings.create({
        user_id: user.id,
        is_demo_mode_active: true,
        demo_store_id: null
      });
    }

    return Response.json({
      success: true,
      cleared_rows: cleared,
      clear_leftovers: clearLeftovers,
      patients_by_store: stores.map((store, i) => ({ name: store.name, patients: patientCounts[i] })),
      city: cityName || null,
      province_state: provinceState,
      store_id: stores[0]?.id || null,
      store_count: stores.length,
      patient_count: patients.length,
      driver_count: demoDrivers.length,
      dispatcher_count: demoDispatchers.length + 1,
      route_count: createdRoutes.length,
      stores: stores.map((store) => ({ name: store.name, address: store.address })),
      drivers: driverReport
    });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
});
