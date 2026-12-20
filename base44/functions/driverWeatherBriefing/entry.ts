// driverWeatherBriefing — 9am DAILY driver briefing (weather + day preview).
// Runs every day (weekends included). Audience: drivers who are SCHEDULED for
// the briefing date OR are the DEFAULT driver for the date — mirroring
// DriverScheduleCalendar's resolution:
//   1. Schedule-resolved: per-store slots for today's day-of-week
//      (weekday_am/pm, saturday_am/pm, sunday_am/pm), with date-specific
//      DriverScheduleOverride taking priority over the store's default driver.
//      '__booked_off__' / '__none__' means nobody works that slot.
//   2. Delivery-driven: drivers with non-cancelled patient/InterStore
//      deliveries today (the calendar's second binding) — a driver with a
//      route today always gets the briefing even if no schedule slot is set.
//
// Each driver receives a push: current weather + today's high/low/precip/wind
// for their city, stop count, first pickup time, and outstanding COD total.
// Weather: Open-Meteo (free, no API key).
//
// Params: { dry_run?: boolean, test_driver_id?: string }
// Push delivery is INLINED (web-push VAPID + FCM v1) — same constraints as
// driverCodBriefing (unauthenticated scheduled runs).
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';
import webpush from 'npm:web-push@3.6.7';

// OWNER REPORT (Dec 19 2026): pushes were opening "wizardworxx.com" instead of
// rxdeliver.wizardworxx.com. A relative url ('/', '/DriverPayroll') is resolved by
// the RECEIVING browser against whatever origin its push subscription was created
// on, so a desktop Chrome that subscribed back on the bare wizardworxx.com keeps
// opening that host forever. Every click target is now pinned to the app's real
// host here, server side, so the destination no longer depends on the device.
const APP_ORIGIN = 'https://rxdeliver.wizardworxx.com';
function absUrl(u: any): string {
  const raw = String(u == null || u === '' ? '/' : u).trim();
  if (/^https?:\/\//i.test(raw)) {
    // An absolute link to the retired bare / www host is re-homed; any other
    // absolute link (preview, external) is left exactly as given.
    try {
      const parsed = new URL(raw);
      if (parsed.hostname === 'wizardworxx.com' || parsed.hostname === 'www.wizardworxx.com') {
        return APP_ORIGIN + parsed.pathname + parsed.search + parsed.hash;
      }
    } catch (_) { /* fall through */ }
    return raw;
  }
  return APP_ORIGIN + (raw.startsWith('/') ? raw : '/' + raw);
}


class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }

const requireAdminIfAuthenticated = async (b44) => {
  const ok = await b44.auth.isAuthenticated().catch(() => false);
  if (!ok) return null;
  const u = await b44.auth.me().catch(() => null);
  if (u?.role !== 'admin') throw new HttpError(403, 'Forbidden: Admin access required');
  return u;
};

// ── FCM HTTP v1 access token (service account JWT → OAuth2 token) ──────
let _cachedFcmToken = null;
function base64UrlEncode(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function pemToArrayBuffer(pem) {
  const b64 = pem.replace('-----BEGIN PRIVATE KEY-----', '').replace('-----END PRIVATE KEY-----', '').replace(/\s+/g, '');
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}
async function getFcmAccessToken(serviceAccountJson) {
  const now = Math.floor(Date.now() / 1000);
  if (_cachedFcmToken && _cachedFcmToken.expiresAt - 60 > now) return _cachedFcmToken.token;
  let creds;
  try { creds = JSON.parse(serviceAccountJson); } catch { return null; }
  const { client_email, private_key } = creds;
  if (!client_email || !private_key) return null;
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimSet = base64UrlEncode(JSON.stringify({
    iss: client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600,
  }));
  const key = await crypto.subtle.importKey('pkcs8', pemToArrayBuffer(private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = base64UrlEncode(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${claimSet}`)));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claimSet}.${signature}` }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.access_token) return null;
  _cachedFcmToken = { token: json.access_token, expiresAt: now + 3600 };
  return json.access_token;
}

// ── Push sending (inlined parity with driverCodBriefing) ─────────────────
async function sendPushToUser(base44, userId, title, body, url, tag) {
  const vapidPublicKey = Deno.env.get('VAPID_PUBLIC_KEY');
  const vapidPrivateKey = Deno.env.get('VAPID_PRIVATE_KEY');
  const vapidSubject = Deno.env.get('VAPID_SUBJECT');
  const fcmServiceAccountJson = Deno.env.get('FCM_SERVICE_ACCOUNT_JSON');
  let fcmProjectId = null;
  try { fcmProjectId = fcmServiceAccountJson ? JSON.parse(fcmServiceAccountJson).project_id : null; } catch { fcmProjectId = null; }

  const userSettingsRecords = await base44.asServiceRole.entities.UserSettings.filter({ user_id: userId }).catch(() => []);
  const deviceProfiles = userSettingsRecords?.[0]?.device_settings_profiles || {};

  const subscriptions = await base44.asServiceRole.entities.PushSubscription.filter({ user_id: userId }).catch(() => []);
  if (!subscriptions || subscriptions.length === 0) return { sent: 0, skipped: 0, removed: 0, errors: [] };

  const notifData = { title, body, url: absUrl(url), tag: tag || undefined };

  const hasFcmSub = subscriptions.some((s) => s.endpoint?.startsWith('fcm://'));
  let fcmAccessToken = null;
  if (hasFcmSub && fcmServiceAccountJson && fcmProjectId) fcmAccessToken = await getFcmAccessToken(fcmServiceAccountJson);

  let sent = 0, removed = 0, skipped = 0;
  const errors = [];
  await Promise.all(subscriptions.map(async (sub) => {
    const isFCM = sub.endpoint?.startsWith('fcm://');
    if (!isFCM) {
      const profile = sub.device_identifier ? deviceProfiles[sub.device_identifier] : null;
      if (profile && profile.notifications_enabled === false) { skipped++; return; }
    }
    if (isFCM) {
      const fcmToken = sub.endpoint.replace('fcm://', '');
      if (!fcmToken) { skipped++; return; }
      if (!fcmAccessToken || !fcmProjectId) { errors.push({ error: 'FCM not configured or token exchange failed' }); return; }
      try {
        const fcmMessage = {
          token: fcmToken,
          data: { url: absUrl(url) },
          android: { priority: 'high', notification: { tag: tag || undefined, channel_id: 'default', icon: 'ic_stat_notify', color: '#22c55e' } },
        };
        fcmMessage.notification = { title, body };
        const fcmResponse = await fetch(`https://fcm.googleapis.com/v1/projects/${fcmProjectId}/messages:send`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${fcmAccessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: fcmMessage }),
        });
        if (fcmResponse.ok) sent++;
        else {
          const errBody = await fcmResponse.json().catch(() => ({}));
          const errStatus = errBody?.error?.status;
          if (errStatus === 'NOT_FOUND' || errStatus === 'UNREGISTERED') {
            await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
            removed++;
          } else errors.push({ error: `FCM HTTP ${fcmResponse.status}` });
        }
      } catch (err) { errors.push({ error: err.message || String(err) }); }
    } else {
      if (!vapidPublicKey || !vapidPrivateKey || !vapidSubject) { errors.push({ error: 'VAPID keys not configured' }); return; }
      try {
        webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
        const pushSubscription = { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh_key, auth: sub.auth_key } };
        await webpush.sendNotification(pushSubscription, JSON.stringify(notifData));
        sent++;
      } catch (err) {
        if (err?.statusCode === 410 || err?.statusCode === 404) {
          await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
          removed++;
        } else errors.push({ error: err.message || String(err) });
      }
    }
  }));
  return { sent, skipped, removed, errors };
}

// ── Helpers ─────────────────────────────────────────────────────────────
const unwrapEntityRecord = (r) => {
  if (!r || typeof r !== 'object') return null;
  if (r.data && typeof r.data === 'object') return { ...r.data, id: r.data.id || r.id };
  return r;
};
async function listAll(base44, entityName, sortField, limit = 2000) {
  const out = [];
  const res = await base44.asServiceRole.entities[entityName].list(sortField, limit).catch(() => []);
  const rows = Array.isArray(res) ? res : (Array.isArray(res?.data) ? res.data : []);
  rows.forEach((r) => { const u = unwrapEntityRecord(r); if (u) out.push(u); });
  return out;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchByIds(base44, entityName, ids) {
  const out = [];
  const unique = Array.from(new Set(ids.filter(Boolean)));
  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    const res = await base44.asServiceRole.entities[entityName].filter({ id: { $in: chunk } }).catch(() => []);
    (Array.isArray(res) ? res : []).forEach((r) => { const u = unwrapEntityRecord(r); if (u) out.push(u); });
    if (i + 50 < unique.length) await sleep(100);
  }
  return out;
}
function edmontonToday() {
  // YYYY-MM-DD in America/Edmonton
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Edmonton', year: 'numeric', month: '2-digit', day: '2-digit' });
  return fmt.format(new Date());
}
function edmontonDow(dateStr) {
  return new Date(`${dateStr}T12:00:00-06:00`).getUTCDay(); // noon Edmonton anchor
}
function slotKeysFor(dow) {
  if (dow === 0) return ['sunday_am', 'sunday_pm'];
  if (dow === 6) return ['saturday_am', 'saturday_pm'];
  return ['weekday_am', 'weekday_pm'];
}
function defaultDriverIdFor(store, slotKey) {
  return ({ weekday_am: store.weekday_am_driver_id, weekday_pm: store.weekday_pm_driver_id, saturday_am: store.saturday_am_driver_id, saturday_pm: store.saturday_pm_driver_id, sunday_am: store.sunday_am_driver_id, sunday_pm: store.sunday_pm_driver_id })[slotKey] || null;
}
function slotEnabledFor(store, slotKey) {
  return !!({ weekday_am: store.weekday_am_enabled, weekday_pm: store.weekday_pm_enabled, saturday_am: store.saturday_am_enabled, saturday_pm: store.saturday_pm_enabled, sunday_am: store.sunday_am_enabled, sunday_pm: store.sunday_pm_enabled })[slotKey];
}
function slotStartFor(store, slotKey) {
  return ({ weekday_am: store.weekday_am_start, weekday_pm: store.weekday_pm_start, saturday_am: store.saturday_am_start, saturday_pm: store.saturday_pm_start, sunday_am: store.sunday_am_start, sunday_pm: store.sunday_pm_start })[slotKey] || null;
}
const money = (v) => `$${(Number(v) || 0).toFixed(2)}`;

// WMO weather interpretation codes → short text
function wmoText(code) {
  const m = {
    0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Overcast',
    45: 'Fog', 48: 'Fog', 51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle',
    56: 'Freezing drizzle', 57: 'Freezing drizzle', 61: 'Light rain', 63: 'Rain', 65: 'Heavy rain',
    66: 'Freezing rain', 67: 'Freezing rain', 71: 'Light snow', 73: 'Snow', 75: 'Heavy snow',
    77: 'Snow grains', 80: 'Rain showers', 81: 'Rain showers', 82: 'Violent showers',
    85: 'Snow showers', 86: 'Heavy snow showers', 95: 'Thunderstorm', 96: 'Thunderstorm w/ hail', 99: 'Severe thunderstorm',
  };
  return m[code] || 'Mixed';
}

// ── Weather: Open-Meteo → met.no → wttr.in (3-provider fallback) ─────────
// NOTE (updated Sep 28 2026 — same root cause as the dashboard weather bar
// bug): Open-Meteo free tier is rate-limited per egress IP; the shared
// function-runtime IP can occasionally 429. When that happened, the OLD
// order fell to wttr.in next — but wttr.in serves a stale CACHED "current"
// reading (confirmed live: showed 9°C in the 8am briefing when the real temp
// was ~3-4°C all morning per Open-Meteo's own hourly actuals). met.no is a
// live forecast API with no such staleness issue, so it's now the FIRST
// fallback; wttr.in is demoted to last resort. Open-Meteo also gets one retry
// on a transient failure before falling through, so brief blips don't
// silently drop to a worse source. All providers normalize to the same shape:
// { current: { temp, feels, text, wind }, daily: { high, low, precipProb, snowCm, text }, source }
const _weatherCache = new Map(); // cityId -> entry (10-min TTL)

function mapWttrDesc(v) {
  const d = (v || '').toLowerCase();
  if (d.includes('thunder')) return 'Thunderstorm';
  if (d.includes('snow') || d.includes('sleet') || d.includes('blizzard') || d.includes('ice')) return 'Snow';
  if (d.includes('rain') || d.includes('drizzle') || d.includes('shower')) return 'Rain';
  if (d.includes('fog') || d.includes('mist')) return 'Fog';
  if (d.includes('overcast')) return 'Overcast';
  if (d.includes('partly cloudy')) return 'Partly cloudy';
  if (d.includes('clear') || d.includes('sunny')) return 'Clear';
  return 'Mixed';
}
function mapMetNoSymbol(s) {
  const c = (s || '');
  if (c.includes('thunder')) return 'Thunderstorm';
  if (c.includes('sleet')) return 'Sleet';
  if (c.includes('snow')) return 'Snow';
  if (c.includes('rain')) return 'Rain';
  if (c.includes('fog')) return 'Fog';
  if (c.startsWith('partlycloudy')) return 'Partly cloudy';
  if (c.startsWith('cloudy')) return 'Cloudy';
  if (c.startsWith('clearsky')) return 'Clear';
  return 'Mixed';
}

async function fetchOpenMeteo(lat, lon) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,precipitation` +
    `&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,snowfall_sum,weather_code` +
    `&timezone=America%2FEdmonton&forecast_days=1`;
  const res = await fetch(url).catch(() => null);
  if (!res || !res.ok) return null;
  const j = await res.json().catch(() => null);
  if (!j?.current || !j?.daily) return null;
  return {
    current: { temp: Math.round(j.current.temperature_2m), feels: Math.round(j.current.apparent_temperature), text: wmoText(j.current.weather_code), wind: Math.round(j.current.wind_speed_10m) },
    daily: { high: Math.round(j.daily.temperature_2m_max?.[0]), low: Math.round(j.daily.temperature_2m_min?.[0]), precipProb: j.daily.precipitation_probability_max?.[0] ?? null, snowCm: j.daily.snowfall_sum?.[0] ?? 0, text: wmoText(j.daily.weather_code?.[0]) },
    source: 'open-meteo',
  };
}
async function fetchWttr(lat, lon) {
  const res = await fetch(`https://wttr.in/${lat},${lon}?format=j1`, { headers: { 'User-Agent': 'RxDeliver-Briefing/1.0' } }).catch(() => null);
  if (!res || !res.ok) return null;
  const j = await res.json().catch(() => null);
  const cur = j?.current_condition?.[0];
  const today = j?.weather?.[0];
  if (!cur || !today) return null;
  let precipProb = 0;
  for (const h of (today.hourly || [])) precipProb = Math.max(precipProb, Number(h?.chanceofrain) || 0, Number(h?.chanceofsnow) || 0);
  const text = mapWttrDesc(cur.weatherDesc?.[0]?.value);
  return {
    current: { temp: Math.round(Number(cur.temp_C)), feels: Math.round(Number(cur.FeelsLikeC)), text, wind: Math.round(Number(cur.windspeedKmph) || 0) },
    daily: { high: Math.round(Number(today.maxtempC)), low: Math.round(Number(today.mintempC)), precipProb: precipProb || null, snowCm: Number(today.totalSnow_cm) || 0, text },
    source: 'wttr.in',
  };
}
async function fetchMetNo(lat, lon) {
  const res = await fetch(`https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${Number(lat).toFixed(4)}&lon=${Number(lon).toFixed(4)}`, {
    headers: { 'User-Agent': 'RxDeliver-Driver-Briefing/1.0 (github.com/TheWizard1328/Shoppers)' },
  }).catch(() => null);
  if (!res || !res.ok) return null;
  const j = await res.json().catch(() => null);
  const ts = j?.properties?.timeseries;
  if (!ts?.length) return null;
  const first = ts[0]?.data || {};
  const inst = first.instant?.details || {};
  const sym = first.next_1_hours?.summary?.symbol_code || first.next_6_hours?.summary?.symbol_code || first.next_12_hours?.summary?.symbol_code || '';
  const todayStr = edmontonToday();
  let hi = -999, lo = 999;
  for (const t of ts) {
    if (!String(t.time || '').startsWith(todayStr)) continue;
    const temp = t?.data?.instant?.details?.air_temperature;
    if (Number.isFinite(temp)) { if (temp > hi) hi = temp; if (temp < lo) lo = temp; }
  }
  if (hi === -999) { hi = inst.air_temperature; lo = inst.air_temperature; }
  const text = mapMetNoSymbol(sym);
  return {
    current: { temp: Math.round(inst.air_temperature || 0), feels: Math.round(inst.air_temperature || 0), text, wind: Math.round((inst.wind_speed || 0) * 3.6) },
    daily: { high: Math.round(hi), low: Math.round(lo), precipProb: null, snowCm: 0, text },
    source: 'met.no',
  };
}
async function getWeatherForCity(cityId, lat, lon) {
  const cached = _weatherCache.get(cityId);
  if (cached && Date.now() - cached.fetchedAt < 10 * 60 * 1000) return cached;
  let entry = await fetchOpenMeteo(lat, lon);
  if (!entry) {
    console.warn(`[driverWeatherBriefing] Open-Meteo failed for city ${cityId}, retrying once...`);
    entry = await fetchOpenMeteo(lat, lon);
  }
  if (!entry) {
    console.warn(`[driverWeatherBriefing] Open-Meteo retry failed for city ${cityId}, falling to met.no`);
    entry = await fetchMetNo(lat, lon);
  }
  if (!entry) {
    console.warn(`[driverWeatherBriefing] met.no failed for city ${cityId}, falling to wttr.in (last resort — may be stale)`);
    entry = await fetchWttr(lat, lon);
  }
  if (entry) { entry.fetchedAt = Date.now(); _weatherCache.set(cityId, entry); }
  return entry;
}

// ── Main ────────────────────────────────────────────────────────────────
async function handleBriefing(base44, params = {}) {
  const dryRun = !!params?.dry_run;
  const testDriverId = params?.test_driver_id || null;
  const startedAt = Date.now();

  const today = edmontonToday();
  const dow = edmontonDow(today);

  // 1. Load schedule + reference data
  const [stores, overrides, appUsers, cities, todaysDeliveries, appSettingsRows] = await Promise.all([
    listAll(base44, 'Store', 'name'),
    base44.asServiceRole.entities.DriverScheduleOverride.filter({ date: today }).catch(() => []),
    listAll(base44, 'AppUser', 'full_name'),
    listAll(base44, 'City', 'name'),
    base44.asServiceRole.entities.Delivery.filter({ delivery_date: today }).catch(() => []),
    base44.asServiceRole.entities.AppSettings.filter({ setting_key: 'refresh_intervals' }).catch(() => []),
  ]);
  const _winterRaw = appSettingsRows?.[0]?.setting_value?.winter_mode || {};
  const coldThresholdMinC = Number.isFinite(Number(_winterRaw.cold_threshold_min_c))
    ? Number(_winterRaw.cold_threshold_min_c)
    : Number.isFinite(Number(_winterRaw.cold_threshold_c)) ? Number(_winterRaw.cold_threshold_c) : -15;
  // OWNER RULE Dec 1 2026: the briefing is the winter-mode thermostat. Winter mode
  // turns itself ON when the day's forecast low is at or below the "Enable" setting
  // (currently -15) and OFF once the temperature is at or above the "Disable" setting
  // (currently -5). Both numbers come from winter_mode, never hardcoded, and the band
  // between them is a hysteresis hold: whatever state it is in stays put.
  const coldThresholdMaxC = Number.isFinite(Number(_winterRaw.cold_threshold_max_c))
    ? Number(_winterRaw.cold_threshold_max_c) : -5;
  const overrideMap = new Map();
  for (const o of (overrides?.data || overrides || [])) {
    const rec = unwrapEntityRecord(o) || o;
    if (rec?.date && rec?.store_id && rec?.slot_key) overrideMap.set(`${rec.date}|${rec.store_id}|${rec.slot_key}`, rec);
  }
  const appUserById = new Map();
  for (const u of appUsers) if (u?.user_id) appUserById.set(u.user_id, u);
  const cityById = new Map(cities.map((c) => [c.id, c]));

  // 2. Resolve today's working drivers
  // scheduleMap: driverId -> { slotStart, storeName, storeCityId }
  const scheduleMap = new Map();
  const noteDriver = (driverId, store, slotKey) => {
    if (!driverId || driverId === '__booked_off__' || driverId === '__none__') return;
    if (!scheduleMap.has(driverId)) scheduleMap.set(driverId, {});
    const slotStart = slotStartFor(store, slotKey);
    const schedEntry = scheduleMap.get(driverId);
    if (slotStart && (!schedEntry.slotStart || slotStart < schedEntry.slotStart)) schedEntry.slotStart = slotStart;
    if (store?.city_id) schedEntry.storeCityId = store.city_id;
  };
  for (const store of stores) {
    for (const sk of slotKeysFor(dow)) {
      if (!slotEnabledFor(store, sk)) continue;
      const override = overrideMap.get(`${today}|${store.id}|${sk}`);
      const effective = override ? override.driver_id : defaultDriverIdFor(store, sk);
      noteDriver(effective, store, sk);
    }
  }

  // Delivery-driven: drivers with patient/InterStore deliveries today
  const deliveryDriverIds = new Set();
  const routeDeliveriesByDriver = new Map(); // driverId -> non-cancelled non-cycling deliveries
  for (const dRaw of (todaysDeliveries?.data || todaysDeliveries || [])) {
    const d = unwrapEntityRecord(dRaw) || dRaw;
    if (!d?.driver_id) continue;
    if (d.status === 'cancelled') continue;
    const isPatient = !!(d.patient_id && d.patient_id !== '');
    const isInterStore = !!(d._interstore_source_id || d._interstore_dest_id);
    if (!isPatient && !isInterStore) continue;
    if (d.is_cycling_marker) continue;
    deliveryDriverIds.add(d.driver_id);
    if (!routeDeliveriesByDriver.has(d.driver_id)) routeDeliveriesByDriver.set(d.driver_id, []);
    routeDeliveriesByDriver.get(d.driver_id).push(d);
  }

  // 3. Outstanding COD totals per driver (dedupe parity with driverCodBriefing)
  let codTotalByDriver = new Map();
  let catalogItems = await listAll(base44, 'SquareCatalogItems', '-updated_date');
  const seenCodKeys = new Set();
  catalogItems = catalogItems.filter((x) => {
    const key = x.delivery_id || `nodel:${x.item_name}|${x.amount}|${x.store_id}`;
    if (seenCodKeys.has(key)) return false;
    seenCodKeys.add(key);
    return true;
  });
  if (catalogItems.length) {
    const deliveryIds = catalogItems.map((x) => x.delivery_id).filter(Boolean);
    const codDeliveries = await fetchByIds(base44, 'Delivery', deliveryIds);
    const deliveryById = new Map(codDeliveries.map((d) => [d?.id, d]));
    for (const item of catalogItems) {
      const del = item.delivery_id ? deliveryById.get(item.delivery_id) : null;
      if (!del?.driver_id) continue;
      codTotalByDriver.set(del.driver_id, (codTotalByDriver.get(del.driver_id) || 0) + (Number(item.amount) || 0));
    }
  }

  // 4. Build per-driver briefings
  const allDriverIds = new Set([...scheduleMap.keys(), ...deliveryDriverIds]);
  if (testDriverId) {
    allDriverIds.clear();
    if (scheduleMap.has(testDriverId) || deliveryDriverIds.has(testDriverId)) allDriverIds.add(testDriverId);
  }

  const briefings = [];
  const weatherFailures = [];
  for (const driverId of allDriverIds) {
    const au = appUserById.get(driverId);
    const driverName = au?.full_name || au?.name || (routeDeliveriesByDriver.get(driverId)?.[0]?.driver_name) || 'Driver';
    const sched = scheduleMap.get(driverId) || {};

    // City resolution: driver's assigned city → store's city → first city
    const cityId = au?.city_id || (Array.isArray(au?.city_ids) ? au.city_ids[0] : null) || sched.storeCityId || cities[0]?.id || null;
    const city = cityById.get(cityId) || null;
    let weather = null;
    if (city && Number.isFinite(Number(city.latitude)) && Number.isFinite(Number(city.longitude))) {
      weather = await getWeatherForCity(city.id, city.latitude, city.longitude);
      if (!weather) weatherFailures.push(driverName);
    } else {
      weatherFailures.push(driverName);
    }

    // Day preview
    const myDeliveries = routeDeliveriesByDriver.get(driverId) || [];
    const stopCount = myDeliveries.length;
    let firstPickup = sched.slotStart || null;
    for (const d of myDeliveries) {
      if (d.delivery_time_start && (!firstPickup || d.delivery_time_start < firstPickup)) firstPickup = d.delivery_time_start;
    }
    const codTotal = codTotalByDriver.get(driverId) || 0;

    // Compose body
    const lines = [];
    if (weather) {
      const w = weather;
      lines.push(`${w.current.text}, ${w.current.temp}°C (feels ${w.current.feels}°C)`);
      lines.push(`Today: ${w.daily.text}, high ${w.daily.high}° / low ${w.daily.low}°`);
      const bits = [];
      if (w.daily.precipProb != null) bits.push(`${w.daily.precipProb}% precip`);
      if (w.daily.snowCm && w.daily.snowCm > 0) bits.push(`${w.daily.snowCm} cm snow`);
      bits.push(`wind ${w.current.wind} km/h`);
      lines.push(bits.join(' · '));
      if (w.daily.low <= coldThresholdMinC) lines.push(`❄️ Cold day — bundle up.`);
    } else {
      lines.push('Weather unavailable');
    }
    if (stopCount > 0) {
      lines.push(`Route: ${stopCount} stop${stopCount === 1 ? '' : 's'}${firstPickup ? ` · first stop ${firstPickup}` : ''}`);
    } else if (sched.slotStart) {
      lines.push(`Shift starts ${sched.slotStart}`);
    }
    if (codTotal > 0) lines.push(`COD to collect: ${money(codTotal)}`);
    if (lines.length === 1 && lines[0] === 'Weather unavailable') lines.push('No route or shift data for today.');

    briefings.push({
      driver_id: driverId,
      driver_name: driverName,
      city: city?.name || null,
      city_id: city?.id || null,
      weather: weather ? { ...weather.current, high: weather.daily.high, low: weather.daily.low, precip: weather.daily.precipProb, snowCm: weather.daily.snowCm, forecast: weather.daily.text, source: weather.source } : null,
      stop_count: stopCount,
      first_pickup: firstPickup,
      cod_total: Math.round(codTotal * 100) / 100,
      push_body: lines.join('\n'),
      scheduled: scheduleMap.has(driverId),
      delivery_driven: deliveryDriverIds.has(driverId),
    });
  }

  // 5. Push
  const pushes = [];
  if (!dryRun) {
    for (const b of briefings) {
      const title = `Morning Briefing — ${today.slice(5).replace('-', '/')}`;
      // In-app Message copy in a 'Weather Briefing' system thread (owner
      // request, Sep 28 2026) — same shape as the COD Briefing thread.
      let inAppMessageId = null;
      try {
        const created = await base44.asServiceRole.entities.Message.create({
          sender_id: 'weather_briefing',
          sender_name: 'Weather Briefing',
          receiver_id: b.driver_id,
          receiver_name: b.driver_name,
          conversation_id: ['weather_briefing', b.driver_id].sort().join('_'),
          content: b.push_body,
          read: false,
          message_type: 'text',
        });
        inAppMessageId = created?.id || null;
      } catch (err) {
        console.log('[weather-briefing] Message.create failed:', err?.message || String(err));
      }
      const chatUrl = `/?openChat=weather_briefing&openChatName=${encodeURIComponent('Weather Briefing')}`;
      const push = await sendPushToUser(base44, b.driver_id, title, b.push_body, chatUrl, `morning-briefing-${today}`);
      pushes.push({ driver_id: b.driver_id, driver_name: b.driver_name, in_app_message_id: inAppMessageId, sent: push.sent, skipped: push.skipped, removed: push.removed, errors: push.errors });
      await sleep(150);
    }
  }

  // 6. Seed the dashboard_weather day High/Low from this briefing (owner
  // request, Sep 28 2026): the morning briefing's forecast high/low becomes
  // the day H/L for every device (kept in the AppSettings record — never
  // localStorage, which can get cleared). Monotonic blend with any
  // same-day values already tracked by the 5-min poll: the High can only
  // RAISE, the Low can only DROP.
  const weatherSettings = { updated: false, cities: [] };
  if (!dryRun) {
    try {
      // Deterministic pick + duplicate cleanup (Oct 9 2026): sort by
      // -updated_date; abort seeding on read failure rather than creating a
      // duplicate record (which previously split the weather bar's history).
      const rows = await base44.asServiceRole.entities.AppSettings.filter({ setting_key: 'dashboard_weather' }, '-updated_date', 50, 0).catch(() => null);
      if (!rows) { console.log('[weather-briefing] dashboard_weather read failed — skipping seed (no duplicate create)'); }
      const rec = rows?.[0] || null;
      if (rows) for (const extra of rows.slice(1)) {
        if (extra?.id && extra.id !== rec?.id) await base44.asServiceRole.entities.AppSettings.delete(extra.id).catch(() => {});
      }
      const value = rec?.setting_value ? { ...rec.setting_value, cities: { ...(rec.setting_value.cities || {}) } } : { cities: {} };
      const seenCityIds = new Set();
      let touched = false;
      for (const b of briefings) {
        if (!b.weather || !b.city_id || seenCityIds.has(b.city_id)) continue;
        const high = Number(b.weather.high);
        const low = Number(b.weather.low);
        if (!Number.isFinite(high) || !Number.isFinite(low)) continue;
        seenCityIds.add(b.city_id);
        const entry = { ...(value.cities[b.city_id] || {}) };
        const prevSameDay = entry.hl_day === today ? entry : null;
        entry.city_id = b.city_id;
        entry.city_name = entry.city_name || b.city || null;
        entry.hl_day = today;
        entry.day_high = Math.max(high, Number.isFinite(Number(prevSameDay?.day_high)) ? Number(prevSameDay.day_high) : -Infinity);
        entry.day_low = Math.min(low, Number.isFinite(Number(prevSameDay?.day_low)) ? Number(prevSameDay.day_low) : Infinity);
        value.cities[b.city_id] = entry;
        touched = true;
        weatherSettings.cities.push(`${entry.city_name}: H ${entry.day_high} / L ${entry.day_low}`);
      }
      if (touched) {
        if (rec?.id) {
          await base44.asServiceRole.entities.AppSettings.update(rec.id, { setting_value: value });
        } else if (rows && rows.length === 0) {
          await base44.asServiceRole.entities.AppSettings.create({
            setting_key: 'dashboard_weather',
            setting_value: value,
            description: 'Dashboard weather thermometer bar — per-city current/high/low + server-tracked day_high/day_low (High only raises, Low only drops)',
          });
        }
        weatherSettings.updated = true;
      }
    } catch (err) {
      console.log('[weather-briefing] dashboard_weather seeding failed:', err?.message || String(err));
      weatherSettings.error = err?.message || String(err);
    }
  }

  // 7. WINTER MODE AUTO TOGGLE (owner rule Dec 1 2026)
  // The morning briefing is the thermostat: day low at/below the Enable setting
  // turns winter mode ON; the live temperature at/above the Disable setting turns
  // it OFF; anything in between leaves the current state alone (hysteresis, so a
  // -8 afternoon does not flap the mode back and forth). Thresholds are read from
  // winter_mode every run, so changing them in Admin Utilities changes the rule.
  const winterAuto = {
    thresholds: { enable_at_or_below_c: coldThresholdMinC, disable_at_or_above_c: coldThresholdMaxC },
    day_low_c: null, current_c: null, city: null,
    enabled_before: _winterRaw?.enabled === true,
    enabled_after: _winterRaw?.enabled === true,
    changed: false, reason: null, error: null,
  };
  if (!dryRun) {
    try {
      const _row = appSettingsRows?.[0] || null;
      const _withWeather = (briefings || []).filter((b) => b?.weather && Number.isFinite(Number(b.weather.low)));
      if (_row?.id && _withWeather.length > 0) {
        // Day low across every city the briefing covers — the coldest place any
        // driver will work today is what justifies winter mode.
        const dayLow = Math.min(..._withWeather.map((b) => Number(b.weather.low)));
        // Live temperature from the app's primary city (cities[0]) when it has a
        // briefing, else the first driver's city: one reading decides the exit.
        const _primary = _withWeather.find((b) => b.city_id && b.city_id === cities?.[0]?.id) || _withWeather[0];
        const currentC = Number.isFinite(Number(_primary?.weather?.temp)) ? Number(_primary.weather.temp) : null;
        winterAuto.day_low_c = dayLow;
        winterAuto.current_c = currentC;
        winterAuto.city = _primary?.city || null;
        let next = null;
        if (dayLow <= coldThresholdMinC) {
          next = true;
          winterAuto.reason = `day low ${dayLow}C at or below ${coldThresholdMinC}C`;
        } else if (currentC !== null && currentC >= coldThresholdMaxC) {
          next = false;
          winterAuto.reason = `current ${currentC}C at or above ${coldThresholdMaxC}C`;
        } else {
          winterAuto.reason = `holding ${_winterRaw?.enabled === true ? 'on' : 'off'} (low ${dayLow}C, now ${currentC}C)`;
        }
        if (next !== null && next !== (_winterRaw?.enabled === true)) {
          const nextWinter = { ...(_winterRaw || {}), enabled: next, auto_toggled_at: new Date().toISOString(), auto_reason: winterAuto.reason };
          await base44.asServiceRole.entities.AppSettings.update(_row.id, {
            setting_value: { ...(_row.setting_value || {}), winter_mode: nextWinter },
          });
          winterAuto.enabled_after = next;
          winterAuto.changed = true;
          console.log('[weather-briefing] winter mode auto-toggled to', next, '-', winterAuto.reason);
        }
      }
    } catch (err) {
      winterAuto.error = err?.message || String(err);
      console.log('[weather-briefing] winter mode auto-toggle failed:', winterAuto.error);
    }
  }

  return {
    success: true,
    dry_run: dryRun,
    generated_at: new Date().toISOString(),
    briefing_date: today,
    totals: { drivers: briefings.length, pushed: pushes.filter((p) => p.sent > 0).length },
    weather_failures: weatherFailures,
    drivers: briefings,
    pushes,
    dashboard_weather_seeding: weatherSettings,
    winter_mode_auto: winterAuto,
    duration_ms: Date.now() - startedAt,
  };
}

Deno.serve(async (req) => {
  const base44 = createClientFromRequest(req);
  await requireAdminIfAuthenticated(base44);
  const params = await req.json().catch(() => ({}));
  return Response.json(await handleBriefing(base44, params));
});