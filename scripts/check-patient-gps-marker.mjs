#!/usr/bin/env node
// OWNER REPORT (Dec 23 2026): "we need to fix the Update GPS option in the stop card
// popup menu. I clicked it with the cross hairs here and it updated the marker GPS to
// here." The record moved and the pin did not.
// Evidence: two PatientGPSLog rows 17 seconds apart, both source=user action=crosshair,
// 41 m then 2 m, from the desktop editor; the pin in his screenshot sat ~43 m from the
// crosshair, which is exactly the distance the record had moved.
// Cause: a local patient write updated IndexedDB, queued the server write and fired the
// offlineMutations bus, which has no React subscriber. The server echo that would refresh
// the dashboard's patient list is suppressed for local writes, so the patients array kept
// the pre-write record and every marker built from it stayed put. Store and InterStore
// pickups had the same bug fixed on Nov 20 2026 with their own window events; a patient
// marker reads the patients ARRAY, so the record itself has to reach state.
// This guard walks the whole chain in the real sources and fails if any link goes missing.
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const fail = [];
const ok = [];
const check = (name, cond, why) => (cond ? ok.push(name) : fail.push(`${name} — ${why}`));

const mutations = read('src/components/utils/offlineMutations.jsx');
const gps = read('src/components/utils/patientGPSUpdater.jsx');
const appData = read('src/components/utils/AppDataContext.jsx');
const layout = read('src/Layout.jsx');
const map = read('src/components/dashboard/DeliveryMap.jsx');

// 1. The GPS updater must write through the local-first gateway, never straight to the server.
check('Update GPS writes through updatePatientLocal',
  /await updatePatientLocal\(patientId, \{[\s\S]{0,200}latitude: nextLatitude/.test(gps),
  'a bare entities.Patient.update would skip IDB, the queue and the marker refresh');
check('Update GPS does not write patient coords straight to the server',
  !/entities\.Patient\.update\([^)]*latitude/.test(gps),
  'bypassing the gateway loses offline-first behaviour and the marker refresh');

// 2. The gateway must push the saved patient onto the realtime bus.
const updPatient = mutations.slice(mutations.indexOf('export const updatePatientLocal'));
const broadcastAt = updPatient.indexOf("broadcastMutation('Patient', 'update'");
check('updatePatientLocal broadcasts the saved Patient record',
  broadcastAt !== -1,
  'without this the patients array never changes and the marker stays at the old spot');
check('the broadcast carries the merged record, not the raw patch',
  broadcastAt !== -1 && /broadcastMutation\('Patient', 'update', patientId, updatedPatient\)/.test(updPatient),
  'a partial patch would drop fields from the merged state copy');
check('the broadcast comes after the local IDB save',
  updPatient.indexOf('offlineDB.bulkSave(offlineDB.STORES.PATIENTS') !== -1 &&
  updPatient.indexOf('offlineDB.bulkSave(offlineDB.STORES.PATIENTS') < broadcastAt,
  'broadcasting before the save could publish a record IDB does not have yet');
check('the broadcast is fire-and-forget',
  /broadcastMutation\('Patient', 'update'[\s\S]{0,120}\.catch\(/.test(updPatient),
  'a failed marker refresh must never fail or slow the patient write');

// 3. AppDataContext must consume the realtime bus and route Patient events into state.
check('AppDataContext subscribes to the realtime bus', /subscribeToRealtime\(/.test(appData),
  'nobody would receive the broadcast');
check('AppDataContext routes Patient events to the batcher',
  /resolvedEntityType === 'Patient'[\s\S]{0,200}scheduleRealtimeEntityUpdate\('Patient'/.test(appData),
  'a Patient event that is not batched never reaches state');
check('the Patient batch is applied through updatePatientsLocally',
  /updatePatientsLocally/.test(appData),
  'the batched upserts must land in the patients array');

// 4. The provider's updater merges upserts into the patients array and mirrors the global.
const layoutUpdater = layout.slice(layout.indexOf('updatePatientsLocally:'));
check('updatePatientsLocally merges upserts into the array',
  /upserts \|\| \[\]\)\.forEach/.test(layoutUpdater) && /map\.set\(item\.id/.test(layoutUpdater),
  'the record must replace its entry, not be appended twice');
check('updatePatientsLocally keeps window.__appPatients in step',
  /window\.__appPatients = _next/.test(layoutUpdater),
  'hot paths read the global mirror, which must not hold the old coords');

// 5. The map must rebuild markers when the patient list changes.
const markerMemoStart = map.indexOf('rawDeliveryMarkers, hasIncompleteStops } = useMemo(');
const markerMemoBody = markerMemoStart === -1 ? '' : map.slice(markerMemoStart, markerMemoStart + 20000);
const markerDepsIdx = markerMemoBody.indexOf('\n  }, [');
const markerDeps = markerDepsIdx === -1 ? '' : markerMemoBody.slice(markerDepsIdx, markerDepsIdx + 400);
check('the marker memo depends on the patient list',
  /safePatients|patientById/.test(markerDeps),
  'a memo keyed only on deliveries would keep the old marker after the patient moved');
check('patient markers take their coords from the patient record',
  /latitude: patient\.latitude/.test(map),
  'a delivery copy of the coords would go stale on its own');

// 6. The store and InterStore paths must keep their own events (Nov 20 2026 fix).
check('store pickups still dispatch storeGpsUpdated',
  /dispatchEvent\(new CustomEvent\('storeGpsUpdated'/.test(gps),
  'the pickup marker relies on this tick');
check('InterStore stops still dispatch interStoreGpsUpdated',
  /dispatchEvent\(new CustomEvent\('interStoreGpsUpdated'/.test(gps),
  'the InterStore marker relies on this tick');
check('the map still listens for both ticks',
  /addEventListener\('interStoreGpsUpdated'/.test(map) && /addEventListener\('storeGpsUpdated'/.test(map),
  'the events would be dispatched into nothing');

console.log(`\ncheck:patient-gps-marker — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log('  an Update GPS tap moves the record AND the marker');
