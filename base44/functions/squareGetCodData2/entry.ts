import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const normalizeText = (v) => String(v || '').trim();
const toAmountCents = (v) => Math.max(0, Math.round(Number(v || 0)));
const requireUser = async (b44) => { const u = await b44.auth.me().catch(() => null); if (!u) throw new HttpError(401, 'Unauthorized'); return u; };
// Proceeds when unauthenticated (scheduled workflow via $BASE44_SERVICE_TOKEN —
// same pattern as squarePruneCatalogDb / driverCodBriefing, both of which found
// that token resolves as UNAUTHENTICATED in this app's auth context). A real
// user session (normal page load) still must resolve via auth.me().
const requireUserOrScheduled = async (b44) => {
  const isAuth = await b44.auth.isAuthenticated().catch(() => false);
  if (!isAuth) return null; // unauthenticated scheduled context — proceed
  return requireUser(b44); // real session present — must resolve to a user
};
const ensureSquareToken = () => { const t = Deno.env.get('SQUARE_ACCESS_TOKEN'); if (!t) throw new HttpError(500, 'Square credentials not configured'); return t; };
const SQUARE_BASE_URL = 'https://connect.squareup.com';
const SQUARE_VERSION = '2025-01-23';
const SQUARE_API_MAX_RETRIES = 3;
const SQUARE_RETRY_BASE_DELAY_MS = 400;
const isRetryableSquareStatus = (s) => [408, 409, 429, 500, 502, 503, 504].includes(Number(s));

async function squareFetch(path, method, accessToken, body) {
  let lastError=null;
  for (let attempt=1;attempt<=SQUARE_API_MAX_RETRIES;attempt++) {
    try {
      const response=await fetch(`${SQUARE_BASE_URL}${path}`,{method,headers:{Authorization:`Bearer ${accessToken}`,'Content-Type':'application/json','Square-Version':SQUARE_VERSION},body:body?JSON.stringify(body):undefined});
      const text=await response.text();const json=text?JSON.parse(text):{};
      if(!response.ok){const msg=json?.errors?.map((e)=>e.detail).join(', ')||`Square API error ${response.status}`;lastError=new HttpError(response.status,msg);if(attempt<SQUARE_API_MAX_RETRIES&&isRetryableSquareStatus(response.status)){await sleep(SQUARE_RETRY_BASE_DELAY_MS*attempt);continue;}throw lastError;}
      return json;
    } catch(error){lastError=error;if(attempt<SQUARE_API_MAX_RETRIES){await sleep(SQUARE_RETRY_BASE_DELAY_MS*attempt);continue;}throw lastError;}
  }
  throw lastError||new Error('Square API request failed');
}

const TRANSACTION_RETENTION_DAYS = 90;
const MATCH_DATE_STRICT_DAYS = 7;
const MAX_TRANSACTION_ORDERS = 2000;
const DELIVERY_BULK_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const DB_WRITE_BATCH_SIZE = 10;
const formatLocalDate = (d) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
// ── SAME-DATE-OR-FUTURE EVIDENCE (owner rule Nov 12 2026) ────────────────────
// A delivery's COD may only be tied to a Square transaction dated on the
// delivery's own day or later. Earlier money belongs to a different day and must
// never confirm a COD (it used to, via the padded day window and the ±10 day
// proximity search).
const EDM_OFFSET_MS = 21600000;
const edmDayNumOf = (ms) => Number.isFinite(ms) ? Math.floor((ms - EDM_OFFSET_MS) / 86400000) : NaN;
const edmDayNumForDate = (dateStr) => {
  const raw = String(dateStr || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return NaN;
  const t = Date.parse(`${raw}T06:00:00Z`);
  return Number.isFinite(t) ? edmDayNumOf(t) : NaN;
};
const isSameDayOrFuture = (saleMs, dateStr) => {
  const d = edmDayNumForDate(dateStr), x = edmDayNumOf(saleMs);
  if (!Number.isFinite(d) || !Number.isFinite(x)) return true;
  return x >= d;
};
const txMomentMs = (t) => {
  const raw = t?.raw_square_data || {};
  const cands = [raw?.closed_at, raw?.created_at, raw?.updated_at, raw?.payment?.created_at, raw?.payment?.updated_at, raw?.order?.closed_at, raw?.order?.created_at, t?.occurred_at, t?.transaction_date, t?.created_date];
  for (const c of cands) { const ms = c ? Date.parse(String(c)) : NaN; if (Number.isFinite(ms) && ms > 0) return ms; }
  return NaN;
};

const unwrapEntityRecord = (r) => { if (!r || typeof r !== 'object') return null; if (r.data && typeof r.data === 'object') return { ...r.data, id: r.data.id || r.id }; return r; };
const shouldRefreshDeliveries = (at, force=false) => { if (force) return true; const ms = new Date(at||0).getTime(); return !Number.isFinite(ms)||ms<=0||Date.now()-ms>=DELIVERY_BULK_REFRESH_INTERVAL_MS; };
const getTransactionRetentionStartMs = () => { const t = new Date(); t.setHours(0,0,0,0); t.setDate(t.getDate()-TRANSACTION_RETENTION_DAYS); return t.getTime(); };
const shouldIgnoreManualOrderLabel = (v) => ['top ups','top up','topup','tip','top'].includes(String(v||'').replace(/\s+/g,' ').trim().toLowerCase());
const normalizeMatchName = (v) => normalizeText(v).replace(/\s+/g,' ').replace(/\s-\s\$\d+(?:\.\d{2})?$/,'').replace(/^(\d{2})-(\d{2})/,'$1/$2').toLowerCase();
const getPreferredStoreAbbreviation = (store) => { const n=normalizeText(store?.abbreviation); if (n) return n.toUpperCase(); const ts=normalizeText(store?.name).split(/[^a-zA-Z0-9]+/).map((p)=>p.trim()).filter(Boolean); if (!ts.length) return 'NA'; if (ts.length===1) return ts[0].slice(0,2).toUpperCase(); return ts.map((t)=>t[0]).join('').slice(0,2).toUpperCase(); };
const buildItemSignature = (n, c) => `${normalizeText(n)}::${toAmountCents(c)}`;

function extractItemNameAbbr(itemName) { const m = String(itemName||'').match(/\(([^)]+)\)/); return m ? normalizeText(m[1]).toUpperCase() : ''; }
function getStoreAbbreviationVariants(store) {
  const vs=new Set();const push=(v)=>{const n=normalizeText(v);if(!n)return;vs.add(n.toLowerCase());n.split(/[^a-zA-Z0-9]+/).map((p)=>p.trim().toLowerCase()).filter(Boolean).forEach((p)=>vs.add(p));};
  push(store?.abbreviation);push(store?.name);return Array.from(vs);
}
const itemNameContainsStore=(itemName,store)=>{const n=normalizeMatchName(itemName);return !!n&&getStoreAbbreviationVariants(store).some((v)=>n.includes(v));};
// Resolve a store by matching its abbreviation as a standalone token in the FULL
// item name text. Searches across ALL stores (not location-scoped) because multiple
// stores share one Square location (card). The abbreviation in the item name is the
// authoritative store signal — never the Square Location ID alone. Returns null when
// no store's abbreviation appears as a token in the text.
const resolveStoreByAbbrInText = (text, allStores) => {
  const tokens = new Set(tokenizeName(text));
  if (!tokens.size) return null;
  for (const s of allStores) {
    const abbr = normalizeText(s?.abbreviation).toLowerCase();
    if (abbr && abbr.length >= 2 && tokens.has(abbr)) return s;
  }
  return null;
};
function buildStoresByLocationId(stores, activeConfigById) {
  const map = new Map();
  for (const s of stores||[]) { const c = activeConfigById.get(s?.square_location_config_id); if (!c?.square_location_id) continue; const lid = c.square_location_id; if (!map.has(lid)) map.set(lid, []); map.get(lid).push(s); }
  return map;
}
function resolveStoreForItem(itemName, locationId, storesByLocationId) {
  const candidates = storesByLocationId.get(locationId) || [];
  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0];
  const abbr = extractItemNameAbbr(itemName).toLowerCase();
  if (abbr) { const exact = candidates.find((s) => normalizeText(s?.abbreviation).toLowerCase() === abbr); if (exact) return exact; const partial = candidates.find((s) => getStoreAbbreviationVariants(s).some((v) => v === abbr || abbr.includes(v) || v.includes(abbr))); if (partial) return partial; }
  return candidates[0];
}
function formatItemName(deliveryDate, storeAbbreviation, patientName) {
  const [,month,day] = String(deliveryDate||'').split('-');
  return `${(month||'00').padStart(2,'0')}/${(day||'00').padStart(2,'0')}(${normalizeText(storeAbbreviation)||'NA'})-${normalizeText(patientName)||'Unknown Patient'}`;
}

function extractCatalogMonthDay(v) {
  const n=normalizeText(v); const iso=n.match(/^\d{4}-(\d{2})-(\d{2})$/); if (iso) return `${iso[1]}-${iso[2]}`;
  const pre=n.slice(0,5); const m=pre.match(/^(\d{2})\/(\d{2})$/); return m?`${m[1]}-${m[2]}`:'';
}
function parseDateValue(value, ref=new Date()) {
  const n=normalizeText(value); const iso=n.match(/^(\d{4})-(\d{2})-(\d{2})$/); if (iso) return new Date(+iso[1],+iso[2]-1,+iso[3]);
  const mdk=extractCatalogMonthDay(n); if (!mdk) return null;
  const [mo,da]=mdk.split('-').map(Number); const rl=new Date(ref.getFullYear(),ref.getMonth(),ref.getDate());
  return [rl.getFullYear()-1,rl.getFullYear(),rl.getFullYear()+1].map((y)=>new Date(y,mo-1,da)).sort((a,b)=>Math.abs(a-rl)-Math.abs(b-rl))[0]||null;
}
const toIsoDate = (v) => { const p=parseDateValue(v); return (p&&!Number.isNaN(p.getTime()))?p.toISOString().slice(0,10):null; };

function tokenizeName(v) { return normalizeMatchName(v).replace(/[^a-z0-9\s]/g,' ').split(' ').map((p)=>p.trim()).filter((p)=>p.length>=2); }
function levenshteinDistance(a,b) { const l=String(a||'');const r=String(b||'');if(!l)return r.length;if(!r)return l.length;const m=Array.from({length:l.length+1},()=>Array(r.length+1).fill(0));for(let i=0;i<=l.length;i++)m[i][0]=i;for(let j=0;j<=r.length;j++)m[0][j]=j;for(let i=1;i<=l.length;i++)for(let j=1;j<=r.length;j++){const c=l[i-1]===r[j-1]?0:1;m[i][j]=Math.min(m[i-1][j]+1,m[i][j-1]+1,m[i-1][j-1]+c);}return m[l.length][r.length]; }
function notesContainPatientName(notesValue, patientName) {
  const nn=normalizeMatchName(notesValue).replace(/[^a-z0-9\s]/g,' ');const np=normalizeMatchName(patientName).replace(/[^a-z0-9\s]/g,' ');if(!nn||!np)return false;if(nn.includes(np))return true;
  const pt=tokenizeName(np);const nt=tokenizeName(nn);if(!pt.length||!nt.length)return false;
  if(pt.every((t)=>nt.some((n)=>n.includes(t)||t.includes(n))))return true;
  const ol=pt.filter((t)=>nt.some((n)=>n.includes(t)||t.includes(n))).length;if(pt.length>=2&&ol>=Math.min(2,pt.length))return true;
  return pt.every((t)=>nt.some((n)=>{const d=levenshteinDistance(t,n);return Math.max(t.length,n.length)>=4&&d<=1;}));
}

const getCatalogItemLocationIds = (item) => Array.from(new Set([...(item?.present_at_location_ids||[]),...(item?.item_data?.variations||[]).flatMap((v)=>v?.present_at_location_ids||[])].filter(Boolean)));
const getCatalogItemAmountCents = (item) => { const vs=item?.item_data?.variations||[]; const v=vs.find((e)=>e?.item_variation_data?.price_money?.amount!=null)||vs[0]; return toAmountCents(v?.item_variation_data?.price_money?.amount); };
const isStructuredCodName = (v) => /^\d{2}[\/-]\d{2}\([^)]+\)-.+/.test(String(v||'').trim());
function structuredCodNamesMatch(txName, catalogName) {
  if (!isStructuredCodName(txName) || !isStructuredCodName(catalogName)) return null;
  if (normalizeText(txName) !== normalizeText(catalogName)) return false;
  return true;
}

async function listActiveCatalogItems(accessToken) {
  const objects=[];let cursor;
  do{const json=await squareFetch('/v2/catalog/search','POST',accessToken,{object_types:['ITEM'],include_deleted_objects:false,archived_state:'ARCHIVED_STATE_NOT_ARCHIVED',limit:1000,cursor});objects.push(...(json.objects||[]));cursor=json.cursor;if(cursor)await sleep(200);}while(cursor);
  return objects;
}
async function listOrders(locationIds, startAt, accessToken, maxOrders=2000, states=['COMPLETED','OPEN'], sortOrder='DESC', endAt=null) {
  if(!locationIds.length)return[];const orders=[];let cursor=null;
  do{const json=await squareFetch('/v2/orders/search','POST',accessToken,{location_ids:locationIds,cursor,limit:500,query:{filter:{state_filter:{states},date_time_filter:{created_at:{start_at:startAt,end_at:endAt||undefined}}},sort:{sort_field:'CREATED_AT',sort_order:sortOrder}}});orders.push(...(json.orders||[]));cursor=json.cursor||null;if(cursor&&orders.length<maxOrders)await sleep(200);}while(cursor&&orders.length<maxOrders);
  return orders.slice(0,maxOrders);
}

function isOrderFullyRefunded(order) {
  const netTotal = order?.net_amounts?.total_money?.amount;
  if (netTotal != null && Number(netTotal) <= 0) return true;
  const returnTotal = order?.return_amounts?.total_money?.amount;
  const orderTotal = order?.total_money?.amount;
  if (returnTotal != null && orderTotal != null && Number(orderTotal) > 0 && Number(returnTotal) >= Number(orderTotal)) return true;
  return false;
}
function buildRefundedOrderIdSet(orders) {
  const s = new Set();
  for (const o of orders || []) { if (isOrderFullyRefunded(o)) s.add(o.id); }
  return s;
}
function flattenOrderItems(orders) {
  const items=[];
  for(const order of orders||[]){
    const lineItems=order?.line_items||[];
    const refundedQtyByUid=new Map();
    for(const rli of order?.return_line_items||[]){const uid=rli?.source_line_item_uid;if(!uid)continue;const rq=Math.round(Number(rli?.quantity||1))||1;refundedQtyByUid.set(uid,(refundedQtyByUid.get(uid)||0)+rq);}
    for(const li of lineItems){
      const itemName=normalizeText(li?.name||li?.note);
      if(!itemName||shouldIgnoreManualOrderLabel(itemName))continue;
      const totalQty=Math.round(Number(li?.quantity||1))||1;
      const refundedQty=refundedQtyByUid.get(li?.uid)||0;
      const netQty=Math.max(0,totalQty-refundedQty);
      if(netQty<=0)continue;
      const eu=toAmountCents(li?.base_price_money?.amount);
      const gr=toAmountCents(li?.gross_sales_money?.amount||li?.total_money?.amount);
      const ac=eu||(totalQty>0?Math.round(gr/totalQty):gr);
      const ts=order?.state==='COMPLETED'?'completed':'pending';
      for(let i=0;i<netQty;i++)items.push({order_id:order?.id,line_item_uid:li?.uid?`${li.uid}-${i}`:(order?.id+'-'+(li?.catalog_object_id||itemName)+'-'+i),location_id:order?.location_id||null,item_name:itemName,amount_cents:ac,catalog_object_id:li?.catalog_object_id||null,payment_date:order?.created_at||null,order_created_at:order?.created_at||null,note:order?.note||'',order_state:order?.state||null,transaction_status:ts});
    }
  }
  return items;
}

async function safeDeleteSquareCatalogObject(catalogObjectId, accessToken) {
  if (!catalogObjectId) return {attempted:false,ok:false};
  let lastFailure=null;
  for (let attempt=1;attempt<=SQUARE_API_MAX_RETRIES;attempt++) {
    try {
      const r=await fetch(`${SQUARE_BASE_URL}/v2/catalog/object/${catalogObjectId}`,{method:'DELETE',headers:{Authorization:`Bearer ${accessToken}`,'Square-Version':SQUARE_VERSION}});
      const text=await r.text();let body=null;try{body=text?JSON.parse(text):null;}catch{body=text||null;}
      if(r.ok||r.status===404)return{attempted:true,ok:true,status:r.status,body};
      lastFailure={attempted:true,ok:false,status:r.status,body};if(attempt<SQUARE_API_MAX_RETRIES&&isRetryableSquareStatus(r.status)){await sleep(SQUARE_RETRY_BASE_DELAY_MS*attempt);continue;}return lastFailure;
    } catch(e){lastFailure={attempted:true,ok:false,error:e?.message||String(e)};if(attempt<SQUARE_API_MAX_RETRIES){await sleep(SQUARE_RETRY_BASE_DELAY_MS*attempt);continue;}return lastFailure;}
  }
  return lastFailure||{attempted:true,ok:false,error:'Delete failed'};
}
async function deleteCatalogObjects(objectIds, accessToken) {
  if (!objectIds.length) return {deleted:[],failed:[]};
  try{await squareFetch('/v2/catalog/batch-delete','POST',accessToken,{object_ids:objectIds});return{deleted:objectIds,failed:[]};}
  catch{const deleted=[];const failed=[];for(const id of objectIds){const r=await safeDeleteSquareCatalogObject(id,accessToken);if(r?.ok)deleted.push(id);else failed.push({objectId:id,result:r});}if(failed.length)throw new Error(`Failed to delete: ${failed.map((e)=>e.objectId).join(', ')}`);return{deleted,failed:[]};}
}

// Batch DB writes in parallel chunks to avoid sequential bottleneck
async function batchWriteEntities(entityApi, operations) {
  const results = [];
  for (let i = 0; i < operations.length; i += DB_WRITE_BATCH_SIZE) {
    const chunk = operations.slice(i, i + DB_WRITE_BATCH_SIZE);
    const chunkResults = await Promise.all(chunk.map((op) =>
      op.type === 'create' ? entityApi.create(op.data) : entityApi.update(op.id, op.data)
    ));
    results.push(...chunkResults);
  }
  return results;
}

// Parse a delivery ID directly out of a Square catalog item's description field
// (format: "COD for <name> | Delivery <24-hex-id>"). Module-level function
// declaration (hoisted) so it's safely callable from anywhere in this file,
// regardless of call-site vs. definition-site ordering within handleGetCodData.
function extractDeliveryIdFromCatalog(item) {
  const desc = String(item?.item_data?.description || '').toLowerCase();
  const m = desc.match(/delivery\s+([a-f0-9]{24})/i);
  return m ? m[1] : null;
}

async function handleGetCodData(base44, payload={}) {
  const t0 = Date.now();
  console.log('[squareGetCodData2] START');
  // Stage timing (speed spec, Sep 30 2026): returned in the response as `timings`
  // so one call shows exactly where the ~60s sync minute goes.
  const timings = [];
  const mark = (label) => timings.push({ label, ms: Date.now() - t0 });
  await requireUserOrScheduled(base44);
  const accessToken = ensureSquareToken();
  const daysBack = Math.max(1, Number(payload?.daysBack||TRANSACTION_RETENTION_DAYS)||TRANSACTION_RETENTION_DAYS);
  const refreshDeliveries = shouldRefreshDeliveries(payload?.lastDeliverySyncAt, payload?.forceDeliveryRefresh===true);
  const lookbackStartAt = new Date(Date.now() - daysBack * 86400000).toISOString();
  // Backfill chunking: a 6-month order scan is fetched month-by-month so each
  // call stays under the client timeout. Deliveries/threshold always span the
  // full daysBack window; only the Square ORDER fetch is chunked.
  const _oc = payload?.orderChunk || null;
  const orderChunk = (_oc && Number.isFinite(Number(_oc.startDaysAgo)) && Number.isFinite(Number(_oc.endDaysAgo)))
    ? { startDaysAgo: Math.max(1, Number(_oc.startDaysAgo)), endDaysAgo: Math.max(0, Number(_oc.endDaysAgo)) }
    : null;
  const orderWindowStartAt = orderChunk ? new Date(Date.now() - orderChunk.startDaysAgo * 86400000).toISOString() : lookbackStartAt;
  const orderWindowEndAt = (orderChunk && orderChunk.endDaysAgo > 0) ? new Date(Date.now() - orderChunk.endDaysAgo * 86400000).toISOString() : null;
  // Backfill (chunked) runs are tx-history jobs (owner spec): they skip the
  // Square catalog mirror, catalog DB writes, and OPEN-order fetching — the
  // regular sync owns those. This keeps each 30-day chunk fast and stops the
  // per-chunk catalog churn.
  const isBackfillRun = orderChunk !== null;

  // ── 1) Fetch ALL entity context in parallel ──────────────────────────
  console.log('[squareGetCodData2] Fetching entity context...');
  // txListLoaded: if the SquareTransaction list call FAILS (rate-limit/timeout
  // mid-backfill), the response cannot contain the retained DB mirror. The
  // frontend must MERGE such a response, never replace-save from it (the Sep
  // 28 backfill wipe: every chunk after the first returned "tx: 0" because
  // this list failed, and the hollow final response replaced 716 good rows).
  let txListLoaded = true;
  const [allLocationConfigs, stores, appUsers, patients, existingTransactionsRaw, existingCatalogDb] = await Promise.all([
    base44.asServiceRole.entities.SquareLocationConfig.list('-updated_date', 500).catch(() => []),
    base44.asServiceRole.entities.Store.list('-updated_date', 500).catch(() => []),
    base44.asServiceRole.entities.AppUser.list('-updated_date', 2000).catch(() => []),
    base44.asServiceRole.entities.Patient.list('-updated_date', 5000).catch(() => []),
    base44.asServiceRole.entities.SquareTransaction.list('-updated_date', 5000).catch(() => { txListLoaded = false; return []; }),
    base44.asServiceRole.entities.SquareCatalogItems.list('-updated_date', 2000).catch(() => []),
  ]);

  const safeAllConfigs = (Array.isArray(allLocationConfigs) ? allLocationConfigs : []).map(unwrapEntityRecord).filter(Boolean);
  const safeConfigs = safeAllConfigs.filter((c) => c?.status === 'active');
  const safeStores = (Array.isArray(stores) ? stores : []).map(unwrapEntityRecord).filter(Boolean);
  const existingTransactions = (Array.isArray(existingTransactionsRaw) ? existingTransactionsRaw : []).map(unwrapEntityRecord).filter(Boolean);
  // ── REGISTER-PAID DELIVERY GUARD (owner report Nov 23 2026) ───────────────
  // Amanda Klymchuk's Oct 28 $10.64 COD kept vanishing from the balance page,
  // the COD page AND Square's catalog. Cause: the delivery never holds
  // cod_confirmed_collected (it reads Cash, unstamped) while a COMPLETED
  // collection SquareTransaction for it carries a real square_payment_id. So the
  // backfill in deliveryNeedsCatalogItem saw "no catalog item, not confirmed" and
  // re-created the item, the match then cancelled/deleted it, and the next run
  // re-created it again — a permanent ping-pong (two tx rows, catalog objects
  // 5SOIOE2A43KGBPN7IZWED53B then OAE66LGH3L5TEEVIXSY7FECT).
  // A completed collection tx WITH a payment id means the register already has
  // the money, so the item must never be re-created for that delivery even when
  // the delivery's own stamp is missing or was reverted by a stale device.
  const registerPaidDeliveryIds = new Set();
  const registerPaidAt = new Map();
  for (const t of existingTransactions) {
    const did = t?.delivery_id ? String(t.delivery_id) : '';
    if (!did) continue;
    if (String(t?.status || '').toLowerCase() !== 'completed') continue;
    if (String(t?.type || '').toLowerCase() !== 'collection') continue;
    if (!t?.square_payment_id) continue;
    registerPaidDeliveryIds.add(did);
    if (!registerPaidAt.has(did)) registerPaidAt.set(did, t?.raw_square_data?.payment_date || t?.updated_date || new Date().toISOString());
  }

  const activeConfigById = new Map(safeConfigs.map((c) => [c.id, c]));
  const storesByLocationId = buildStoresByLocationId(safeStores, activeConfigById);
  const locationIds = Array.from(new Set(safeAllConfigs.map((c) => c?.square_location_id).filter(Boolean)));
  const drivers = (appUsers || []).filter((u) => Array.isArray(u?.app_roles) && u.app_roles.includes('driver'));
  const patientsById = new Map((patients || []).map((p) => [p.id, p]));

  // Build fast lookup index for existing transactions (avoids O(n) scan per item)
  const existingTxIndex = new Map();
  for (const t of existingTransactions) {
    const key = `${normalizeText(t?.square_transaction_id)}::${normalizeText(t?.raw_square_data?.line_item_uid)}`;
    existingTxIndex.set(key, t);
  }

  mark('context_loaded');
  console.log('[squareGetCodData2] Context loaded:', {
    stores: safeStores.length, configs: safeAllConfigs.length, locationIds: locationIds.length,
    existingTx: existingTransactions.length, patients: patientsById.size, drivers: drivers.length,
    elapsed: Date.now() - t0
  });

  // ── 2) Fetch Square API: catalog + orders in parallel (ONE pass each) ─
  // ── 2b) Incremental order fetch (owner speed spec, Sep 28) ─────────────
  // The 90-day full-window order pull is the slowest part of the sync. When the
  // frontend passes orderFetchSince (its last successful fetch minus a 7-day
  // overlap), only COMPLETED orders created since then are pulled — older ones
  // are already mirrored in the retained DB rows, which step 6 merges into the
  // response anyway. OPEN orders keep the full window: they can sit created for
  // days before being rung up, and there are only ever a handful. No marker
  // (or stale >14d) → the original full-window fetch runs, unchanged.
  const _ofsRaw = payload?.orderFetchSince || null;
  const _ofsMs = _ofsRaw ? new Date(_ofsRaw).getTime() : 0;
  const orderFetchSince = (Number.isFinite(_ofsMs) && _ofsMs > 0 && Date.now() - _ofsMs < 14 * 86400000 && _ofsMs <= Date.now()) ? new Date(_ofsMs).toISOString() : null;

  console.log('[squareGetCodData2] Fetching Square catalog + orders...', orderFetchSince ? { incremental: true, since: orderFetchSince } : { incremental: false });
  let liveCatalogItems; let recentOrders;
  if (orderFetchSince) {
    const [catalog, openOrders, completedSince] = await Promise.all([
      listActiveCatalogItems(accessToken),
      listOrders(locationIds, orderWindowStartAt, accessToken, MAX_TRANSACTION_ORDERS, ['OPEN'], 'DESC', orderWindowEndAt),
      listOrders(locationIds, orderFetchSince, accessToken, MAX_TRANSACTION_ORDERS, ['COMPLETED'], 'DESC'),
    ]);
    liveCatalogItems = catalog;
    recentOrders = [...completedSince, ...openOrders];
  } else if (isBackfillRun) {
    // Backfill chunk: COMPLETED orders for this window only. The Square catalog
    // fetch is skipped (the DB catalog mirror below serves the response) and
    // OPEN orders are skipped (the sync owns ringing-item cleanup).
    liveCatalogItems = [];
    recentOrders = await listOrders(locationIds, orderWindowStartAt, accessToken, MAX_TRANSACTION_ORDERS, ['COMPLETED'], 'DESC', orderWindowEndAt);
  } else {
    [liveCatalogItems, recentOrders] = await Promise.all([
      listActiveCatalogItems(accessToken),
      listOrders(locationIds, orderWindowStartAt, accessToken, MAX_TRANSACTION_ORDERS, ['COMPLETED', 'OPEN'], 'DESC', orderWindowEndAt),
    ]);
  }
  let completedOrders = recentOrders;
  // Newest-first cap hit → the oldest part of the window was never fetched.
  // Fetch the remainder oldest-first and merge (dedupe by order id) so the
  // whole daysBack window is covered for collection matching.
  if (!orderFetchSince && recentOrders.length >= MAX_TRANSACTION_ORDERS) {
    const boundary = new Date(new Date(recentOrders[recentOrders.length - 1].created_at).getTime() - 3600000).toISOString();
    const olderOrders = await listOrders(locationIds, orderWindowStartAt, accessToken, 8000, ['COMPLETED', 'OPEN'], 'ASC', boundary || orderWindowEndAt);
    const seen = new Set(completedOrders.map((o) => o.id));
    for (const o of olderOrders) if (!seen.has(o.id)) { completedOrders.push(o); seen.add(o.id); }
    console.log('[squareGetCodData2] two-pass order fetch:', { recent: recentOrders.length, older: olderOrders.length, merged: completedOrders.length });
  }
  console.log('[squareGetCodData2] Square API done:', {
    catalogItems: liveCatalogItems.length, orders: completedOrders.length,
    elapsed: Date.now() - t0
  });

  // ── 3) Process orders → transaction records ───────────────────────────
  const refundedOrderIds = buildRefundedOrderIdSet(completedOrders);
  const paidOrderItems = flattenOrderItems(
    (completedOrders || []).filter((o) => !refundedOrderIds.has(o?.id))
  ).filter((item) => {
    const t = new Date(item?.payment_date || item?.order_created_at || 0).getTime();
    return Number.isFinite(t) && t >= new Date(orderWindowStartAt).getTime();
  });
  mark('square_api_fetch');
  console.log('[squareGetCodData2] Paid order items:', paidOrderItems.length, 'elapsed:', Date.now() - t0);

  // Delivery matching context
  const deliveriesWithAmounts = (await (async () => {
    if (!refreshDeliveries) return [];
    const startDateStr = formatLocalDate(new Date(Date.now() - daysBack * 86400000));
    const endDateStr = formatLocalDate(new Date());
    const storeSquareEligibility = new Map();
    for (const store of safeStores) {
      const c = activeConfigById.get(store?.square_location_config_id);
      if (!c?.square_location_id) continue;
      const fh = Array.isArray(store.app_fee_history) ? store.app_fee_history : [];
      const ae = fh.filter((e) => e?.pays_app_fees === true && e?.effective_date).sort((a, b) => String(a.effective_date).localeCompare(String(b.effective_date)));
      storeSquareEligibility.set(store.id, ae.length > 0 ? ae[0].effective_date : null);
    }
    // COD-only at query level (owner speed spec, Sep 28): the unfiltered 90-day
    // window pulled every delivery (~thousands of rows) and discarded the non-COD
    // ones after download. The $gt filter does that in the database. A [] result
    // falls back to the old unfiltered query once, in case the platform ever
    // rejects the numeric comparison (an honest empty set is confirmed, not
    // mistaken for a filter failure — the fallback returns [] too).
    let rawDeliveries = await base44.asServiceRole.entities.Delivery.filter({ delivery_date: { $gte: startDateStr, $lte: endDateStr }, cod_total_amount_required: { $gt: 0 } }, '-updated_date', 5000).catch(() => []);
    if (!rawDeliveries || rawDeliveries.length === 0) {
      rawDeliveries = await base44.asServiceRole.entities.Delivery.filter({ delivery_date: { $gte: startDateStr, $lte: endDateStr } }, '-updated_date', 5000).catch(() => []);
    }
    const all = (Array.isArray(rawDeliveries) ? rawDeliveries : []).map(unwrapEntityRecord).filter(Boolean);
    return all.filter((d) => { if (!storeSquareEligibility.has(d?.store_id)) return false; const ef = storeSquareEligibility.get(d.store_id); return !(ef && d.delivery_date < ef); });
  })());

  // Build set of failed delivery IDs for catalog cleanup + exclude from matching/return paths.
  // Rule: a delivery marked as 'failed' is exempt from the Square COD Deliveries tab list,
  // the Reconcile flow, and the Square Catalog update path. Its COD catalog item (if any
  // survived the on-failure deletion) is cleaned up during sync.
  const failedDeliveryIds = new Set(deliveriesWithAmounts
    .filter((d) => d?.status === 'failed')
    .map((d) => d?.id)
    .filter(Boolean));
  // Active deliveries = all minus failed — used for transaction matching, catalog linking,
  // and the returned strippedDeliveries payload.
  const activeDeliveriesWithAmounts = deliveriesWithAmounts.filter((d) => d?.status !== 'failed');

  mark('deliveries_loaded');
  console.log('[squareGetCodData2] Deliveries loaded:', deliveriesWithAmounts.length, 'elapsed:', Date.now() - t0);

  // Pre-build delivery index by store_id for faster matching (active deliveries only)
  const deliveriesByStoreId = new Map();
  for (const d of activeDeliveriesWithAmounts) {
    if (!d?.store_id) continue;
    if (!deliveriesByStoreId.has(d.store_id)) deliveriesByStoreId.set(d.store_id, []);
    deliveriesByStoreId.get(d.store_id).push(d);
  }

  const getDriverFromDelivery = (d) => drivers.find((dr) => dr?.user_id === d?.driver_id || dr?.id === d?.driver_id) || null;
  const txIsOnOrAfterDelivery = (payIso, deliveryDate) => { if (!payIso || !deliveryDate) return true; return payIso >= deliveryDate; };
  const sortByDateProximity = (candidates, payIso) => {
    if (!payIso || candidates.length <= 1) return candidates;
    const payMs = new Date(payIso + 'T00:00:00').getTime();
    if (!Number.isFinite(payMs)) return candidates;
    return [...candidates].sort((a, b) => {
      const da = Math.abs(new Date((a.delivery_date || '') + 'T00:00:00').getTime() - payMs);
      const db = Math.abs(new Date((b.delivery_date || '') + 'T00:00:00').getTime() - payMs);
      return da - db;
    });
  };

  // Use store-indexed deliveries. When the item name contains a store abbreviation
  // (found across ALL stores, not just the transaction's location), restrict the
  // candidate pool to that single store's deliveries — this is the authoritative
  // store signal and prevents cross-store mismatches when multiple stores share a
  // Square location/card. Only when the abbreviation is absent do we gather
  // candidates from all stores sharing the transaction's location.
  const getDeliveryCandidatesForItem = (item, resolvedStore) => {
    const payIso = (item?.payment_date || item?.order_created_at || '').slice(0, 10);
    const combined = `${normalizeText(item?.note || '')} ${normalizeText(item?.item_name || '')}`.trim();
    const abbrStore = resolveStoreByAbbrInText(combined, safeStores);
    let candidatePool;
    if (abbrStore) {
      candidatePool = deliveriesByStoreId.get(abbrStore.id) || [];
    } else {
      const locationStores = storesByLocationId.get(item?.location_id) || [];
      candidatePool = [];
      for (const s of locationStores) {
        const storeDels = deliveriesByStoreId.get(s?.id) || [];
        storeDels.forEach((d) => candidatePool.push(d));
      }
    }
    const raw = candidatePool.filter((d) => {
      const da = Math.round(Number(d?.cod_total_amount_required || 0) * 100);
      if (da !== toAmountCents(item?.amount_cents)) return false;
      if (!txIsOnOrAfterDelivery(payIso, d?.delivery_date)) return false;
      const pt = patientsById.get(d?.patient_id);
      return pt && notesContainPatientName(combined, pt.full_name);
    });
    return sortByDateProximity(raw, payIso);
  };
  // Cross-location fallback: when the item name is NOT structured (doesn't follow
  // MM/DD(STORE)-Patient Name), search ALL stores across ALL Square locations.
  // Relies on exact amount match + chronology (tx date >= delivery date) + fuzzy
  // patient name match (handles misspellings and varied name/abbr orderings).
  const getCrossLocationDeliveryCandidates = (item) => {
    const payIso = (item?.payment_date || item?.order_created_at || '').slice(0, 10);
    const combined = `${normalizeText(item?.note || '')} ${normalizeText(item?.item_name || '')}`.trim();
    const candidatePool = [];
    for (const s of safeStores) {
      const storeDels = deliveriesByStoreId.get(s?.id) || [];
      storeDels.forEach((d) => candidatePool.push(d));
    }
    const raw = candidatePool.filter((d) => {
      const da = Math.round(Number(d?.cod_total_amount_required || 0) * 100);
      if (da !== toAmountCents(item?.amount_cents)) return false;
      if (!txIsOnOrAfterDelivery(payIso, d?.delivery_date)) return false;
      const pt = patientsById.get(d?.patient_id);
      return pt && notesContainPatientName(combined, pt.full_name);
    });
    return sortByDateProximity(raw, payIso);
  };

  // Pick the best delivery match from a candidate list using note/id/name heuristics.
  const pickBestFromCandidates = (cands, note, item, payIso, preferredStoreId) => {
    if (!cands.length) return null;
    const ssc = preferredStoreId ? cands.filter((d) => d?.store_id === preferredStoreId) : [];
    const pri = ssc.length ? [...ssc, ...cands.filter((d) => d?.store_id !== preferredStoreId)] : cands;
    const dm = note.match(/delivery\s*(id|#)?\s*[:=-]?\s*([a-f0-9]{24})/i);
    if (dm) { const m = pri.find((d) => d?.id === dm[2]); if (m) return m; }
    const sm = note.match(/\b(?:sid|stop\s*id)\s*[:=-]?\s*([a-z0-9-]+)/i);
    if (sm) { const m = pri.find((d) => normalizeText(d?.stop_id).toLowerCase() === normalizeText(sm[1]).toLowerCase()); if (m) return m; }
    const withinWindow = (d) => { if (!payIso || !d?.delivery_date) return false; const diffMs = new Date(payIso + 'T00:00:00').getTime() - new Date(d.delivery_date + 'T00:00:00').getTime(); return diffMs >= 0 && diffMs <= MATCH_DATE_STRICT_DAYS * 86400000; };
    const closeByNote = pri.find((d) => withinWindow(d) && notesContainPatientName(note, patientsById.get(d?.patient_id)?.full_name || ''));
    if (closeByNote) return closeByNote;
    const closeByName = pri.find((d) => withinWindow(d) && notesContainPatientName(item?.item_name, patientsById.get(d?.patient_id)?.full_name || ''));
    if (closeByName) return closeByName;
    return pri.find((d) => { const p = patientsById.get(d?.patient_id); return p && notesContainPatientName(note, p.full_name); }) || pri.find((d) => { const p = patientsById.get(d?.patient_id); return p && notesContainPatientName(item?.item_name, p.full_name); }) || pri[0];
  };

  const matchDeliveryForItem = (item, resolvedStore) => {
    const note = normalizeText(item?.note || '');
    const payIso = (item?.payment_date || item?.order_created_at || '').slice(0, 10);
    // Primary: location-scoped match (same Square location as the transaction)
    const cands = getDeliveryCandidatesForItem(item, resolvedStore);
    const primary = pickBestFromCandidates(cands, note, item, payIso, resolvedStore?.id);
    if (primary) return primary;
    // Fallback: non-structured names — search across ALL Square locations by
    // amount + chronology + fuzzy patient name (handles misspellings / varied formats)
    if (!isStructuredCodName(item?.item_name)) {
      const xlCands = getCrossLocationDeliveryCandidates(item);
      return pickBestFromCandidates(xlCands, note, item, payIso, resolvedStore?.id);
    }
    return null;
  };

  // Build all transaction records + prepare batch writes
  console.log('[squareGetCodData2] Matching deliveries + building transaction records...');
  const txToCreate = [];
  const txToUpdate = [];
  const transactionRecords = [];
  const seenKeys = new Set();

  for (const item of paidOrderItems) {
    const ukey = `${item?.order_id}::${item?.line_item_uid}`;
    if (seenKeys.has(ukey)) continue;
    seenKeys.add(ukey);
    const combinedText = `${normalizeText(item?.note || '')} ${normalizeText(item?.item_name || '')}`.trim();
    const abbrStore = resolveStoreByAbbrInText(combinedText, safeStores);
    const locationStore = resolveStoreForItem(item?.item_name, item?.location_id, storesByLocationId);
    const resolvedStore = abbrStore || locationStore;
    const md = matchDeliveryForItem(item, resolvedStore);
    const mp = md ? patientsById.get(md?.patient_id) : null;
    const mdr = md ? getDriverFromDelivery(md) : null;
    // Store priority: 1) abbreviation in item name, 2) matched delivery's store,
    // 3) patient's assigned store, 4) location-based fallback (last resort).
    // The Square Location ID alone is never the store determinant when an
    // abbreviation is present, since multiple stores share each card.
    const mdStore = md ? (safeStores || []).find((s) => s?.id === md.store_id) : null;
    const patientStore = mp ? (safeStores || []).find((s) => s?.id === mp.store_id) : null;
    const ms = abbrStore || mdStore || patientStore || locationStore;
    const isCustom = !normalizeText(item?.catalog_object_id);
    const fmtName = md ? formatItemName(md.delivery_date, getPreferredStoreAbbreviation(ms), mp?.full_name || md?.patient_name) : '';
    const dn = isCustom && fmtName ? fmtName : (item?.item_name || '');
    const txKey = `${normalizeText(item?.order_id)}::${normalizeText(item?.line_item_uid)}`;
    const existing = existingTxIndex.get(txKey);
    const pr = {
      square_transaction_id: item?.order_id || null,
      square_payment_id: `${item?.order_id || 'order'}:${item?.line_item_uid || 'line'}`,
      square_catalog_object_id: item?.catalog_object_id || null,
      item_name: dn,
      amount: toAmountCents(item?.amount_cents) / 100,
      amount_cents: toAmountCents(item?.amount_cents),
      type: 'collection',
      status: item?.transaction_status || 'pending',
      delivery_id: md?.id || null,
      patient_id: mp?.id || md?.patient_id || null,
      store_id: ms?.id || md?.store_id || locationStore?.id || null,
      location_id: item?.location_id || null,
      driver_id: md?.driver_id || mdr?.id || mdr?.user_id || null,
      dispatcher_id: md?.created_by_app_user_id || null,
      payment_method: 'card',
      raw_square_data: { ...(existing?.raw_square_data || {}), line_item_uid: item?.line_item_uid || null, payment_date: item?.payment_date || null, order_created_at: item?.order_created_at || null, order_state: item?.order_state || null, notes: item?.note || '', original_item_name: item?.item_name || '', is_custom_amount: isCustom, matched_by: md ? (abbrStore ? 'abbr_store_match' : 'delivery_match') : 'unmatched' }
    };
    if (existing) {
      // Skip update if nothing changed (quick field comparison)
      const changed = existing.item_name !== pr.item_name || existing.status !== pr.status || existing.delivery_id !== pr.delivery_id || existing.driver_id !== pr.driver_id || existing.patient_id !== pr.patient_id || existing.store_id !== pr.store_id;
      if (changed) {
        txToUpdate.push({ type: 'update', id: existing.id, data: pr });
        transactionRecords.push({ id: existing.id, ...pr });
      } else {
        transactionRecords.push(existing);
      }
    } else {
      txToCreate.push({ type: 'create', data: pr });
    }
  }

  console.log('[squareGetCodData2] Transaction prep done:', {
    total: transactionRecords.length, toCreate: txToCreate.length, toUpdate: txToUpdate.length,
    skipped: paidOrderItems.length - txToCreate.length - txToUpdate.length,
    elapsed: Date.now() - t0
  });

  // SKIP DB writes for transactions — the frontend saves transactionRecords to IDB directly.
  // Writing to the online DB was the bottleneck causing 429 timeouts for driver devices.
  // For new transactions (no existing ID), add a synthetic ID so the frontend can dedupe.
  for (const op of txToCreate) {
    transactionRecords.push({ ...op.data, id: `${op.data.square_transaction_id || 'tx'}::${op.data.raw_square_data?.line_item_uid || 'unknown'}` });
  }

  console.log('[squareGetCodData2] Transaction records built (DB writes skipped), elapsed:', Date.now() - t0);

  // ── 4) Build catalog records from live Square catalog ───────────────
  // Role-neutral: link catalog items to deliveries by name+amount+location
  // even when no Square transaction has been recorded yet. Without this, the
  // catalog item's delivery_id stays null, and the frontend's reconciliation
  // fallback falls back to fuzzy patient-name matching against the locally
  // scoped patients state — admins see all patients, drivers see their
  // city's subset, so the same catalog item links for admin but not driver.
  const catalogRecords = (liveCatalogItems || []).reduce((acc, item) => {
    const ac = getCatalogItemAmountCents(item);
    const itemName = item?.item_data?.name || '';
    if (!itemName) return acc;
    const lids = getCatalogItemLocationIds(item);
    if (!lids.length) return acc;
    const mt = (existingTransactions || []).find((t) =>
      normalizeText(t.square_catalog_object_id) === normalizeText(item?.id) ||
      buildItemSignature(t?.item_name, t?.amount_cents ?? Math.round(Number(t?.amount || 0) * 100)) === buildItemSignature(itemName, ac)
    );
    const rl = mt?.location_id && lids.includes(mt.location_id) ? mt.location_id : lids.find((l) => storesByLocationId.has(l)) || lids[0];
    const abbrStore = resolveStoreByAbbrInText(itemName, safeStores);
    const store = abbrStore || resolveStoreForItem(itemName, rl, storesByLocationId);
    let deliveryId = mt?.delivery_id || null;
    let patientId = mt?.patient_id || null;
    let storeId = abbrStore?.id || mt?.store_id || null;
    if (!deliveryId) {
      // No matching transaction yet — try matching the catalog item to a
      // delivery by name + amount + location. Reads only service-role data
      // that is already loaded, so the result is identical for every user
      // regardless of role-scoped offline caches.
      const matchedDelivery = matchDeliveryForItem({ item_name: itemName, note: '', amount_cents: ac, location_id: rl, payment_date: null, order_created_at: null }, store);
      if (matchedDelivery) {
        deliveryId = matchedDelivery.id;
        const matchedPatient = patientsById.get(matchedDelivery.patient_id);
        patientId = matchedPatient?.id || matchedDelivery.patient_id || null;
        if (!storeId) storeId = matchedDelivery.store_id || null;
      }
    }
    // Fallback: parse delivery_id directly from the Square catalog item's
    // description field (format: "COD for <name> | Delivery <24-hex-id>").
    // This handles catalog items created with fallback patient names
    // ("Delivery XXXXXX") where matchDeliveryForItem fails because it
    // requires patient name matching. Without this fallback, delivery_id
    // stays null on the catalog record, which breaks the frontend's
    // catalogDeliveryIds check and causes infinite re-creation loops.
    if (!deliveryId) {
      const descDeliveryId = extractDeliveryIdFromCatalog(item);
      if (descDeliveryId) {
        deliveryId = descDeliveryId;
        // Try to enrich patient/store from the matched delivery
        const descMatchedDelivery = (activeDeliveriesWithAmounts || []).find((d) => d?.id === descDeliveryId);
        if (descMatchedDelivery) {
          const descMatchedPatient = patientsById.get(descMatchedDelivery.patient_id);
          patientId = descMatchedPatient?.id || descMatchedDelivery.patient_id || null;
          if (!storeId) storeId = descMatchedDelivery.store_id || null;
        }
      }
    }
    acc.push({ id: item?.id, square_catalog_object_id: item?.id, square_catalog_version: item?.version || null, item_name: itemName, description: item?.item_data?.description || '', amount: ac / 100, amount_cents: ac, delivery_id: deliveryId, delivery_date: toIsoDate(itemName), patient_id: patientId, store_id: storeId || store?.id || null, location_id: rl, status: 'active' });
    return acc;
  }, []);

  // ── 4b) Cleanup orphaned catalog items for FAILED deliveries ─────────
  // Rule: failed deliveries are exempt from Square COD. Their catalog items should
  // have been deleted by the event-driven syncSquareCods handler when the delivery
  // was marked as failed, but if that deletion timed out or failed, the catalog
  // item persists in Square as an orphan. Here we identify catalog items linked
  // to failed deliveries (via the catalogRecords built in step 4) and include
  // them in the cleanup deletion below.

  // ── 5) Cleanup collected catalog items (reuses fetched data) ─────────
  // ONLY delete by explicit catalog-object ID match — i.e. when the order's
  // line item was actually rung up with this catalog item selected in Square
  // POS. The previous structured-name match path was too aggressive: it
  // deleted any catalog item whose name matched an old paid order's typed
  // line item name, which silently wiped out catalog items created by the
  // "Update Catalog" flow for deliveries that had been paid in a prior
  // Square order with the same structured name. Completed-delivery cleanup
  // is handled separately by the event-driven syncSquareCods handleDeleteCodItem.
  const paidCatalogObjectIds = new Set(paidOrderItems.map((x) => x.catalog_object_id).filter(Boolean));
  // Build a set of catalog object IDs linked to failed deliveries (from catalogRecords)
  const failedCatalogObjectIds = new Set(
    catalogRecords
      .filter((cr) => cr?.delivery_id && failedDeliveryIds.has(cr.delivery_id))
      .map((cr) => cr.square_catalog_object_id)
      .filter(Boolean)
  );

  // Drain the recreated-item backlog. When a previous sync run recreated a catalog
  // item (after a prior cleanup deleted the original), the recreated item carries a
  // brand-new catalog_object_id that no longer matches the historical Square order
  // line item catalog_object_ids — so the paidCatalogObjectIds match silently misses
  // them and they linger in the Square Catalog API as "already collected" items.
  // The catalog item's description carries our own stable delivery_id
  // ("COD for <patient> | Delivery <deliveryId>"), so we use it here to finally
  // delete catalog items whose referenced delivery is already completed+collected.
  // Mirrors the collection rule from syncSquareCods' event trigger.
  // IMPORTANT: Direct payments (Debit/Credit/Cheque/Check) count as "collected" here — those
  // bypass Square entirely via the card machine, so any lingering catalog item is
  // stale and safe to delete. Cash completions must NOT be treated as
  // collected just because cod_payments has an entry: those are exactly the items
  // that need to STAY in the Square catalog until the store actually rings them
  // through the register (tracked via a completed SquareTransaction below).
  // 'Archived' (Oct 1 2026): the Square page Archive action writes the COD off —
  // any lingering catalog item is stale, so archived completions drain like card ones.
  const COLLECTED_PAYMENT_TYPES = new Set(['Debit', 'Credit', 'Cheque', 'Check', 'debit', 'credit', 'cheque', 'check', 'card', 'Card', 'Archived', 'archived']);
  const deliveryHasRecordedCodPayment = (d) => (Array.isArray(d?.cod_payments) ? d.cod_payments : []).some((p) => Number(p?.amount || 0) > 0 && COLLECTED_PAYMENT_TYPES.has(String(p?.type || '')));
  // REFUNDED COD = NOT COLLECTED (owner report Nov 17 2026). When a payment for a
  // COD is refunded in Square, our own SquareTransaction row flips to 'refunded'.
  // That delivery must never be treated as collected again: no stamp, and its
  // catalog item must be allowed to exist (the store still has to ring it).
  const refundedDeliveryIds = new Set(
    (existingTransactions || [])
      .filter((t) => (['refunded', 'refund', 'voided', 'cancelled', 'canceled'].includes(String(t?.status || '').toLowerCase()) || t?.refunded_at) && t?.delivery_id)
      .map((t) => String(t.delivery_id))
  );
  const collectedDeliveryIds = new Set(
    (deliveriesWithAmounts || [])
      .filter((d) => d?.status === 'completed' && deliveryHasRecordedCodPayment(d))
      .map((d) => d?.id)
      .filter(Boolean)
  );
  // Also include deliveries that have ANY Square transaction record (pending or
  // completed). A pending transaction means the item was already rung up in the
  // Square POS (order is OPEN), so the catalog item has been used and should be
  // deleted. A completed transaction means the payment was collected. Either way,
  // the catalog item should not persist in the active catalog.
  for (const tx of transactionRecords) {
    if (tx?.delivery_id && !refundedDeliveryIds.has(String(tx.delivery_id))) {
      collectedDeliveryIds.add(tx.delivery_id);
    }
  }
  // CONFIRMED-collected: the delivery matched a COMPLETED real Square order this
  // run (the store rang it through). Terminal state — see the 5a purge below.
  // Delivery date by id — needed to keep PAST-dated Square rows from confirming
  // a delivery (owner rule Nov 12 2026: same date or future only).
  const deliveryDayDateById = new Map<string, string>();
  for (const d of (deliveriesWithAmounts || [])) if (d?.id) deliveryDayDateById.set(String(d.id), d.delivery_date || '');
  const confirmedCollectedDeliveryIds = new Set(
    (transactionRecords || [])
      .filter((t) => t?.delivery_id && String(t?.status || '').toLowerCase() === 'completed' &&
        !refundedDeliveryIds.has(String(t.delivery_id)) &&
        isSameDayOrFuture(txMomentMs(t), deliveryDayDateById.get(String(t.delivery_id))))
      .map((t) => t.delivery_id)
  );
  // Incremental-fetch safety (owner concern, Sep 28): retained DB tx rows are
  // AUTHORITATIVE collected evidence — a completed row with a real Square
  // transaction id means some previous sync saw the store ring that COD
  // through. Fold them in so the reconcile/delete logic NEVER depends on which
  // orders this particular run happened to download. Without this, a device
  // running an incremental order fetch could miss collections proven only by
  // orders fetched before its since-window, leaving the matching catalog item
  // alive. Stamping these deliveries collected is correct — same rule the
  // squareCodReconcile create path already uses (retained rows = proof).
  for (const t of (existingTransactions || [])) {
    if (t?.delivery_id && String(t?.status || '').toLowerCase() === 'completed' &&
        !refundedDeliveryIds.has(String(t.delivery_id)) &&
        normalizeText(t?.square_transaction_id) !== '' &&
        isSameDayOrFuture(txMomentMs(t), deliveryDayDateById.get(String(t.delivery_id)))) {
      confirmedCollectedDeliveryIds.add(t.delivery_id);
    }
  }

  // ── WIDE-LOOKBACK COLLECTED-CONFIRMED SCAN (multi-line-item orders) ──
  // The default order lookback (daysBack) can't see CODs collected weeks or
  // months ago, especially when several CODs were rung through in ONE
  // multi-item Square transaction (e.g. two COD line items on a single
  // ticket). Those deliveries' original catalog objects were later recreated
  // with new ids, and their DB tx evidence was purged on collection, so none
  // of the in-window guards can see them — every Sync re-creates their
  // catalog items (the "half the CODs keep coming back" churn). Re-scan
  // COMPLETED orders back to the oldest out-of-window candidate and confirm
  // by structured name+amount, matching EACH line item individually so
  // multi-item transactions are handled.
  const wideConfirmedIds = new Set();
  try {
    const isCashCod = (d) => d?.status === 'completed' && Number(d?.cod_total_amount_required || 0) > 0 &&
      (Array.isArray(d?.cod_payments) ? d.cod_payments : []).some((p) => ['cash'].includes(String(p?.type || '').toLowerCase()) && Number(p?.amount || 0) > 0);
    // IN-WINDOW INCLUDED (owner report, Sep 28: 139 already-collected CODs since
    // Jun 30 flooded the reconcile list). The old `< lookbackStartAt` filter
    // excluded in-window candidates from the name+amount signature scan — their
    // bookkeeping txs were purged on collection and real Square orders carry no
    // delivery_id, so nothing ever stamped them and they reappeared as "New
    // Catalog Items" forever. Now EVERY unstamped completed cash COD candidate
    // (in-window or not) is scanned against completed Square orders by exact
    // name+amount signature and stamped cod_confirmed_collected on match.
    // Skip candidates scanned within the last 14 days (owner speed spec, Sep 28):
    // this scan re-fetches MONTHS of Square orders every single sync while even
    // one old unmatched candidate exists. Scanned-but-unmatched candidates are
    // negative-stamped below (cod_scan_at) so steady-state syncs skip the scan
    // entirely; the 14-day TTL gives new/late-rung orders a periodic retry.
    const WIDE_SCAN_TTL_MS = 14 * 86400000;
    const scanIsFresh = (d) => {
      const v = d?.cod_scan_at ? new Date(d.cod_scan_at).getTime() : 0;
      return Number.isFinite(v) && v > 0 && Date.now() - v < WIDE_SCAN_TTL_MS;
    };
    const wideCandidates = (activeDeliveriesWithAmounts || []).filter((d) =>
      d?.id && isCashCod(d) && !d?.cod_confirmed_collected &&
      !collectedDeliveryIds.has(d.id) && !confirmedCollectedDeliveryIds.has(d.id) && !refundedDeliveryIds.has(String(d.id)) &&
      !scanIsFresh(d) && d?.delivery_date);
    if (wideCandidates.length > 0) {
      const oldest = wideCandidates.map((d) => String(d.delivery_date)).sort()[0];
      const wideStartAt = new Date(new Date(`${oldest}T00:00:00`).getTime() - 3 * 86400000).toISOString();
      mark('before_wide_scan');
  console.log('[squareGetCodData2] wide collected scan:', { candidates: wideCandidates.length, wideStartAt });
      const wideOrders = await listOrders(locationIds, wideStartAt, accessToken, 6000, ['COMPLETED']);
      const wideItems = flattenOrderItems(wideOrders);
      // Signature → ring moments (owner rule Nov 12 2026). The old plain Set
      // matched a delivery to ANY order line with the same name+amount, even one
      // rung weeks EARLIER, which confirmed finished CODs against past sales.
      const wideSig = new Map();
      for (const it of wideItems) {
        const key = `${normalizeText(it.item_name)}::${toAmountCents(it.amount_cents)}`;
        const ms = Date.parse(String(it?.payment_date || it?.order_created_at || '')) || 0;
        if (!wideSig.has(key)) wideSig.set(key, []);
        wideSig.get(key).push(ms);
      }
      for (const d of wideCandidates) {
        const store = (safeStores || []).find((s) => s?.id === d.store_id) || null;
        const pat = patientsById.get(d.patient_id);
        const pn = normalizeText(pat?.full_name || d?.patient_name) || `Delivery ${d.id.slice(-6)}`;
        const iname = formatItemName(d.delivery_date, getPreferredStoreAbbreviation(store), pn);
        const ac = Math.round(Number(d.cod_total_amount_required || 0) * 100);
        const wideKey = `${normalizeText(iname)}::${ac}`;
        if (refundedSignatureSet.has(wideKey)) continue;
        const sigRings = wideSig.get(wideKey) || [];
        if (sigRings.some((ms) => isSameDayOrFuture(ms, d.delivery_date))) wideConfirmedIds.add(d.id);
      }
      if (wideConfirmedIds.size > 0) {
        for (const id of wideConfirmedIds) { collectedDeliveryIds.add(id); confirmedCollectedDeliveryIds.add(id); }
        console.log('[squareGetCodData2] wide collected-confirmed:', wideConfirmedIds.size, 'delivery(ies):', [...wideConfirmedIds].join(','));
      }
      // Negative-stamp every scanned candidate that did NOT match, so the next
      // sync skips it (and skips the whole months-wide order re-fetch) for 14
      // days. Batched to avoid a per-row API storm.
      const scanStamp = new Date().toISOString();
      const unmatchedIds = wideCandidates.map((d) => d.id).filter((id) => !wideConfirmedIds.has(id));
      for (let i = 0; i < unmatchedIds.length; i += 50) {
        await Promise.all(unmatchedIds.slice(i, i + 50).map((id) =>
          base44.asServiceRole.entities.Delivery.update(id, { cod_scan_at: scanStamp }).catch(() => null)));
      }
      if (unmatchedIds.length > 0) console.log('[squareGetCodData2] wide scan negative-stamped:', unmatchedIds.length, 'candidate(s) — skipped for 14 days');
    }
  } catch (e) { console.warn('[squareGetCodData2] wide collected scan failed:', e?.message || e); }

  // Catalog items that are already linked to a SquareTransaction record (i.e. they
  // show a "Transaction ID" in the UI). The link is the same the catalog builder's
  // `mt` lookup uses: direct catalog_object_id match OR name+amount signature match.
  // The direct-ID check covers the catalog-tap POS path; the signature check covers
  // the custom-line-item path. Both must be drained — paidCatalogObjectIds alone
  // only sees historical Square orders' line-item catalog_object_ids, which miss
  // items whose catalog_object_id was recreated since the original payment.
  const txCatalogObjectIds = new Set();
  const txSignatureSet = new Set();
  // REAL-order filter: a transaction only counts as "used in Square POS" when it
  // carries a square_transaction_id (matched from an actual Square order).
  // PENDING records WITHOUT one are our own bookkeeping from catalog item
  // creation (handleCreateCodItem writes them with the live item's exact id,
  // name and amount) — treating those as collected deleted every still-active
  // catalog item on each Sync, including cash-collected CODs that must stay in
  // the catalog until the store rings them through the register.
  const DEAD_TX_STATUSES = new Set(['refunded', 'cancelled', 'canceled', 'voided', 'declined', 'failed']);
  const realPosTransactions = (existingTransactions || []).filter(
    (t) => normalizeText(t?.square_transaction_id) !== '' && !DEAD_TX_STATUSES.has(String(t?.status || '').toLowerCase())
  );
  for (const t of realPosTransactions) {
    const cid = normalizeText(t?.square_catalog_object_id);
    if (cid && cid !== '') txCatalogObjectIds.add(cid);
    const sig = buildItemSignature(t?.item_name, t?.amount_cents ?? Math.round(Number(t?.amount || 0) * 100));
    if (sig && sig !== '::0') txSignatureSet.add(sig);
  }
  // REFUNDED POS RINGS CANNOT CONFIRM ANYTHING (owner report Nov 17 2026: Amanda
  // Klymchuk's Oct 28 $10.64 COD was rung on Nov 5 by mistake; refunding it left
  // the Square ORDER still looking COMPLETED/paid because the refund sits on the
  // payment, so every name+amount scan re-confirmed the delivery and deleted the
  // recreated catalog item. Any item name+amount whose OWN payment was refunded
  // is now excluded from every confirmation path.
  const refundedSignatureSet = new Set();
  for (const t of (existingTransactions || [])) {
    const st = String(t?.status || '').toLowerCase();
    if (!['refunded','refund','voided','cancelled','canceled'].includes(st) && !t?.refunded_at) continue;
    const sig = buildItemSignature(t?.item_name, t?.amount_cents ?? Math.round(Number(t?.amount || 0) * 100));
    if (sig && sig !== '::0') refundedSignatureSet.add(sig);
  }

  // Pre-stamped collected deliveries: their leftover Square catalog items must be
  // deleted too. Earlier runs' deletion missed them (the 5a evidence purge removed
  // the tx links the toDelete match relied on), so they lingered in the live
  // catalog forever and showed as "uncollected" in the app's Catalog Items list.
  const allStampedIds = new Set([
    ...collectedDeliveryIds,
    ...(activeDeliveriesWithAmounts || []).filter((d) => d?.cod_confirmed_collected).map((d) => d.id),
  ]);
  const stampedItemNames = new Set();
  for (const d of (activeDeliveriesWithAmounts || [])) {
    if (!d?.cod_confirmed_collected && !collectedDeliveryIds.has(d.id)) continue;
    const store = (safeStores || []).find((s) => s?.id === d.store_id) || null;
    const pat = patientsById.get(d.patient_id);
    const pn = normalizeText(pat?.full_name || d?.patient_name) || `Delivery ${d.id.slice(-6)}`;
    stampedItemNames.add(formatItemName(d.delivery_date, getPreferredStoreAbbreviation(store), pn));
    stampedItemNames.add(formatItemName(d.delivery_date, getPreferredStoreAbbreviation(store), `Delivery ${d.id.slice(-6)}`));
  }
  // Collected-evidence from retained tx history: deliveries with a completed
  // real SquareTransaction row (matched but not yet stamped) are collected —
  // their POS items are deleted. Uncollected items are NEVER deleted, however old.
  const completedTxDeliveryIds = new Set(
    (existingTransactions || [])
      .filter((t) => normalizeText(t?.delivery_id) && normalizeText(t?.square_transaction_id) && String(t?.status || '') === 'completed')
      .map((t) => normalizeText(t.delivery_id))
  );
  const toDelete = (liveCatalogItems || []).filter((item) => {
    if (!item?.id) return false;
    // Delete catalog items for failed deliveries (orphan cleanup)
    if (failedCatalogObjectIds.has(item.id)) return true;
    const varIds = (item?.item_data?.variations || []).map((v) => v?.id).filter(Boolean);
    if (paidCatalogObjectIds.has(item.id)) return true;
    if (varIds.some((v) => paidCatalogObjectIds.has(v))) return true;
    // Catalog item already linked to a SquareTransaction in our DB by direct ID
    // ("has a Transaction ID" via catalog-tap path).
    if (txCatalogObjectIds.has(item.id)) return true;
    if (varIds.some((v) => txCatalogObjectIds.has(v))) return true;
    // Catalog item linked by name+amount signature (custom-line-item path).
    const liveItemName = item?.item_data?.name || '';
    const liveItemAmountCents = getCatalogItemAmountCents(item);
    const liveItemSig = buildItemSignature(liveItemName, liveItemAmountCents);
    if (liveItemSig && liveItemSig !== '::0' && txSignatureSet.has(liveItemSig)) return true;
    // Recreated-item backlog: description → delivery_id → already collected
    const descDeliveryId = extractDeliveryIdFromCatalog(item);
    if (descDeliveryId && allStampedIds.has(descDeliveryId)) return true;
    // Pre-stamped collected delivery's item, matched by name (the durable
    // evidence lives on the Delivery itself, not in purged tx rows)
    if (liveItemName && stampedItemNames.has(normalizeText(liveItemName))) return true;
    // Retained completed tx linked to the desc delivery = collected (stamp may lag)
    if (descDeliveryId && completedTxDeliveryIds.has(descDeliveryId)) return true;
    return false;
  });

  // ── OUT-OF-WINDOW STAMPED-DELIVERY CLEANUP (owner report, Sep 30 2026) ──
  // A lingering catalog item whose Delivery sits OUTSIDE this run's daysBack
  // delivery window (e.g. an April COD synced through the frontend's 90-day
  // window) was invisible to EVERY toDelete path above: allStampedIds /
  // stampedItemNames only see in-window deliveries, its Square order is older
  // than the Square order fetch, and its SquareTransaction rows were purged by
  // the retention floor — so the item survived every sync even though the app
  // showed the delivery as Collected (e.g. 04/06(BD)-Therese/Emile Brochu).
  // The Delivery's cod_confirmed_collected stamp is the durable collected
  // authority — fetch those out-of-window deliveries BY ID and delete their
  // lingering catalog items too. Uncollected out-of-window items are NEVER
  // touched (stamp required).
  let outOfWindowStampedIds = new Set();
  const outOfWindowDeliveryRows = new Map(); // id → row (stamped OR not) — reused by the order-search pass below
  try {
    const inWindowIds = new Set((activeDeliveriesWithAmounts || []).map((d) => d?.id).filter(Boolean));
    const alreadySelected = new Set(toDelete.map((i) => i?.id).filter(Boolean));
    const candidates = new Set();
    for (const item of (liveCatalogItems || [])) {
      if (!item?.id || alreadySelected.has(item.id)) continue;
      const descDeliveryId = extractDeliveryIdFromCatalog(item);
      if (!descDeliveryId || inWindowIds.has(descDeliveryId)) continue; // in-window handled above
      candidates.add(descDeliveryId);
    }
    const idsToFetch = Array.from(candidates).slice(0, 100); // cap per sync — rate safety
    if (idsToFetch.length > 0) {
      console.log('[squareGetCodData2] out-of-window delivery lookup:', idsToFetch.length, 'desc-linked item delivery id(s)');
      const stampedRows = [];
      for (let i = 0; i < idsToFetch.length; i += 10) {
        const chunk = idsToFetch.slice(i, i + 10);
        const rows = await Promise.all(chunk.map((id) =>
          base44.asServiceRole.entities.Delivery.get(id).then(unwrapEntityRecord).catch(() => null)));
        for (const d of rows) {
          if (!d?.id) continue;
          outOfWindowDeliveryRows.set(d.id, d);
          if (d?.cod_confirmed_collected === true) stampedRows.push(d);
        }
        if (i + 10 < idsToFetch.length) await new Promise((r) => setTimeout(r, 100));
      }
      if (stampedRows.length > 0) {
        outOfWindowStampedIds = new Set(stampedRows.map((d) => d.id));
        // Name-based fallback (same double-format set as stampedItemNames): the
        // desc delivery-id link is authoritative, but older items sometimes
        // carry a stale/absent description — the formatted name still matches.
        const stampedRowNames = new Set();
        for (const d of stampedRows) {
          const store = (safeStores || []).find((s) => s?.id === d.store_id) || null;
          const pat = patientsById.get(d.patient_id);
          const pn = normalizeText(pat?.full_name || d?.patient_name) || `Delivery ${String(d.id).slice(-6)}`;
          stampedRowNames.add(formatItemName(d.delivery_date, getPreferredStoreAbbreviation(store), pn));
          stampedRowNames.add(formatItemName(d.delivery_date, getPreferredStoreAbbreviation(store), `Delivery ${String(d.id).slice(-6)}`));
        }
        const extraItems = (liveCatalogItems || []).filter((item) => {
          if (!item?.id || alreadySelected.has(item.id)) return false;
          const descDeliveryId = extractDeliveryIdFromCatalog(item);
          if (descDeliveryId && outOfWindowStampedIds.has(descDeliveryId)) return true;
          const nm = normalizeText(item?.item_data?.name || '');
          return !!(nm && stampedRowNames.has(nm));
        });
        if (extraItems.length > 0) {
          for (const it of extraItems) toDelete.push(it);
          console.log('[squareGetCodData2] out-of-window stamped cleanup:', extraItems.length, 'item(s):', extraItems.map((i) => i?.item_data?.name).join(' | '));
        } else {
          console.log('[squareGetCodData2] out-of-window lookup found', outOfWindowStampedIds.size, 'stamped delivery(ies) but no lingering catalog items matched');
        }
      }
    }
  } catch (e) { console.warn('[squareGetCodData2] out-of-window stamped cleanup failed:', e?.message || e); }

  // ── OUT-OF-WINDOW SQUARE-ORDER SEARCH (owner direction, Sep 30 2026) ──
  // Any lingering catalog item still unselected whose linked delivery is NOT
  // stamped collected gets one more AUTHORITATIVE check: search the Square
  // ORDERS API itself for a matching completed line item (exact item name +
  // amount, ring date within ±10 days of the delivery — same proximity rule
  // as the app UI). A match means the store already rang the COD through, so
  // the catalog item is deleted and the delivery is stamped
  // cod_confirmed_collected so future syncs skip the search entirely.
  // Bounded per sync: 100 candidates, and the orders fetch window is clamped
  // to a 60-day span (oldest candidates first — a big backlog drains over a
  // few syncs instead of one unbounded API pull).
  try {
    const selectedNow = new Set(toDelete.map((i) => i?.id).filter(Boolean));
    const PROXIMITY_MS = 10 * 86400000;
    const clampDate = (str) => new Date(`${String(str).slice(0, 10)}T00:00:00`).getTime();
    // Resolve each lingering out-of-window catalog item's delivery date:
    // desc-linked delivery row first, then the MM/DD date encoded in the item
    // name itself ("04/06(BD)-Name" → that year's April 6, resolved to the
    // recent past).
    const nameDateMs = (name) => {
      const m = String(name || '').match(/^(\d{2})\/(\d{2})\(/);
      if (!m) return null;
      const now = new Date();
      for (const yr of [now.getFullYear(), now.getFullYear() - 1]) {
        const t = Date.UTC(yr, Number(m[1]) - 1, Number(m[2]));
        if (Number.isFinite(t) && t <= Date.now() + 30 * 86400000) return t;
      }
      return null;
    };
    const searchCandidates = [];
    for (const item of (liveCatalogItems || [])) {
      if (!item?.id || selectedNow.has(item.id)) continue;
      const descDeliveryId = extractDeliveryIdFromCatalog(item);
      const row = descDeliveryId ? outOfWindowDeliveryRows.get(descDeliveryId) || null : null;
      if (descDeliveryId && row?.cod_confirmed_collected) continue; // handled by the pass above
      if (descDeliveryId && refundedDeliveryIds.has(String(descDeliveryId))) continue; // refunded COD: item must stay
      const dateMs = row?.delivery_date ? clampDate(row.delivery_date) : nameDateMs(item?.item_data?.name);
      if (!dateMs) continue;
      // OWNER RULE (Nov 12 2026): the ±10 day proximity check matched sales rung
      // BEFORE the delivery. Keep the future side of the window, drop the past.
      const dateStr = row?.delivery_date ? String(row.delivery_date).slice(0, 10) : new Date(dateMs).toISOString().slice(0, 10);
      searchCandidates.push({ item, deliveryId: descDeliveryId || null, dateMs, dateStr });
    }
    if (searchCandidates.length > 0) {
      searchCandidates.sort((a, b) => a.dateMs - b.dateMs);
      const capped = searchCandidates.slice(0, 100);
      const oldest = capped[0].dateMs - PROXIMITY_MS;
      let newest = capped[capped.length - 1].dateMs + PROXIMITY_MS + 4 * 86400000;
      let work = capped;
      // Clamp the orders-fetch span to 60 days — anything outside it retries
      // on a later sync (the backlog drains oldest-first).
      if (newest - oldest > 60 * 86400000) {
        newest = oldest + 60 * 86400000;
        work = capped.filter((c) => c.dateMs - PROXIMITY_MS <= newest);
      }
      const searchStartAt = new Date(oldest).toISOString();
      const searchEndAt = new Date(newest).toISOString();
      mark('before_out_of_window_search');
  console.log('[squareGetCodData2] out-of-window order search:', { candidates: work.length, searchStartAt, searchEndAt });
mark('ootw_orders_fetched');
        const searchOrders = await listOrders(locationIds, searchStartAt, accessToken, 6000, ['COMPLETED'], 'DESC', searchEndAt);
      const refundedIds = buildRefundedOrderIdSet(searchOrders);
      // sig → array of ring timestamps (for the ±10-day proximity check)
      const sigRings = new Map();
      for (const it of flattenOrderItems((searchOrders || []).filter((o) => !refundedIds.has(o?.id)))) {
        const payT = new Date(it?.payment_date || it?.order_created_at || 0).getTime();
        if (!Number.isFinite(payT) || payT <= 0) continue;
        const key = `${normalizeText(it.item_name)}::${toAmountCents(it.amount_cents)}`;
        if (!sigRings.has(key)) sigRings.set(key, []);
        sigRings.get(key).push(payT);
      }
      const matchedItems = [];
      const matchedDeliveryStamps = new Set();
      for (const c of work) {
        const sig = `${normalizeText(c.item?.item_data?.name)}::${getCatalogItemAmountCents(c.item)}`;
        if (refundedSignatureSet.has(sig)) continue;
        const rings = sigRings.get(sig) || [];
        const hit = rings.some((payT) => isSameDayOrFuture(payT, c.dateStr) && payT <= c.dateMs + PROXIMITY_MS);
        if (!hit) continue;
        matchedItems.push(c.item);
        if (c.deliveryId) matchedDeliveryStamps.add(c.deliveryId);
      }
      if (matchedItems.length > 0) {
        for (const it of matchedItems) toDelete.push(it);
        console.log('[squareGetCodData2] out-of-window order-search cleanup:', matchedItems.length, 'item(s):', matchedItems.map((i) => i?.item_data?.name).join(' | '));
        // Stamp the matched deliveries (durable collected authority) so the
        // next sync deletes any future-recreated item instantly via the
        // stamp pass — no second orders search needed.
        const stampIso = new Date().toISOString();
        let stampedCount = 0;
        for (const did of matchedDeliveryStamps) {
          if (await base44.asServiceRole.entities.Delivery.update(did, { cod_confirmed_collected: true, cod_confirmed_collected_at: stampIso }).catch(() => null)) stampedCount++;
          outOfWindowStampedIds.add(did); // 5a purges their DB mirror rows this run
        }
        console.log('[squareGetCodData2] order-search stamped', stampedCount, 'delivery(ies) cod_confirmed_collected');
      } else {
        console.log('[squareGetCodData2] out-of-window order search: no matches among', work.length, 'candidate(s)');
      }
    }
  mark('ootw_search_done');
  } catch (e) { mark('ootw_search_done'); console.warn('[squareGetCodData2] out-of-window order search failed:', e?.message || e); }

  let deletedCatalogIds = [];
  let catalogDeletedDetail = []; // [{name, amount_cents}] for the sync status UI
  let cleanupDbCount = 0;
  let attemptedDeleteObjectIds = new Set();
  if (toDelete.length > 0) {
    const objectIds = toDelete.map((i) => i.id).filter(Boolean);
    attemptedDeleteObjectIds = new Set(objectIds);
mark('before_catalog_delete_api');
      const deleteResult = await deleteCatalogObjects(objectIds, accessToken);
    deletedCatalogIds = deleteResult.deleted || [];
    // SYNC STATUS UI (owner request Oct 9 2026 night): capture the deleted
    // items' names + amounts so the Square Balances page can show
    // "Deleting [name - amount]" while it syncs.
    catalogDeletedDetail = (deletedCatalogIds || []).map((objId) => {
      const item = (toDelete || []).find((i) => i?.id === objId) || null;
      return { name: item?.item_data?.name || null, amount_cents: getCatalogItemAmountCents(item) };
    }).filter((x) => x.name);
    // Clean up DB records for deleted objects — batch in parallel
    const dbCleanupPromises = objectIds.map(async (objId) => {
      const dbMatches = await base44.asServiceRole.entities.SquareCatalogItems.filter({ square_catalog_object_id: objId }).catch(() => []);
      for (const r of dbMatches) { await base44.asServiceRole.entities.SquareCatalogItems.delete(r.id).catch(() => null); cleanupDbCount++; }
      // Also delete stale PENDING SquareTransaction records for this catalog object.
      // These were created as bookkeeping when the catalog item was first created, but
      // the catalog item is now being deleted from Square. Leaving them would cause
      // handleCreateCodItem to skip re-creation with a false "transaction_exists" —
      // trapping the delivery in a state where it can never get a new catalog item.
      const staleTxs = await base44.asServiceRole.entities.SquareTransaction.filter({ square_catalog_object_id: objId, status: 'pending' }).catch(() => []);
      for (const r of staleTxs) { if (r?.sync_frozen === true) continue; await base44.asServiceRole.entities.SquareTransaction.delete(r.id).catch(() => null); }
    });
mark('after_db_cleanup');
      await Promise.all(dbCleanupPromises);
  }

  // ── 5a) Purge DB records for confirmed-collected deliveries ─────────
  // Owner directive (Sep 24 2026): once a COD is confirmed collected by a
  // matching real Square transaction, remove its SquareTransaction AND
  // SquareCatalogItems DB rows entirely. Devices mirror these stores into
  // IndexedDB with replace-semantics saves, so purged rows disappear from
  // every device on the next sync — keeping device storage lean. The Finance
  // Audit ledger (SquareLedgerEntry) and Square's own order history retain the
  // permanent record. OPEN-order (still-ringing) matches keep their tx row.
  // ── Retention floor: earliest uncollected COD delivery date ────────────
  // Owner directive (Sep 26 2026): SquareTransaction history is RETAINED back
  // to the earliest uncollected COD as reference for delivery/catalog
  // comparison. Only collected tx rows OLDER than this floor are purged; the
  // Delivery's cod_confirmed_collected flag remains the primary authority for
  // collected status. SquareCatalogItems rows for collected deliveries are
  // still always purged (the live catalog mirrors only outstanding items).
  const deliveryDateById = new Map((activeDeliveriesWithAmounts || []).map((d) => [d.id, d.delivery_date]));
  const hasCardOrChequePayment = (d) => (Array.isArray(d?.cod_payments) ? d.cod_payments : [])
    .some((p) => ['Debit', 'Credit', 'Cheque', 'Check', 'debit', 'credit', 'cheque', 'check', 'card', 'Card', 'Archived', 'archived'].includes(String(p?.type || '')) && Number(p?.amount || 0) > 0);
  // Floor candidates span 180 days regardless of this run's window: an old
  // uncollected COD outside the 90-day sync window (e.g. June 22) still anchors
  // the retention floor. Oldest-first fetch so a cap keeps the oldest rows —
  // if the oldest slice is all collected we simply over-retain (safe).
  let floorDeliveryRows = [];
  try {
    const floorDays = Math.max(daysBack, 180);
    const fStart = formatLocalDate(new Date(Date.now() - floorDays * 86400000));
    const fEnd = formatLocalDate(new Date());
    // COD-only at query level too — the uncollected-floor candidates below filter
    // cod>0 anyway, so the query filter only removes rows that were downloaded
    // and immediately discarded. This fetch spans up to 180 days, so the win is
    // even bigger than the main fetch. Same [] fallback guard as above.
    let rawFd = await base44.asServiceRole.entities.Delivery.filter({ delivery_date: { $gte: fStart, $lte: fEnd }, cod_total_amount_required: { $gt: 0 } }, 'delivery_date', 5000).catch(() => []);
    if (!rawFd || rawFd.length === 0) {
      rawFd = await base44.asServiceRole.entities.Delivery.filter({ delivery_date: { $gte: fStart, $lte: fEnd } }, 'delivery_date', 5000).catch(() => []);
    }
    const allFd = (Array.isArray(rawFd) ? rawFd : []).map(unwrapEntityRecord).filter(Boolean);
    const floorEligibility = new Map();
    for (const store of safeStores) {
      const c = activeConfigById.get(store?.square_location_config_id);
      if (!c?.square_location_id) continue;
      const fh = Array.isArray(store.app_fee_history) ? store.app_fee_history : [];
      const ae = fh.filter((e) => e?.pays_app_fees === true && e?.effective_date).sort((a, b) => String(a.effective_date).localeCompare(String(b.effective_date)));
      floorEligibility.set(store.id, ae.length > 0 ? ae[0].effective_date : null);
    }
    mark('floor_rows_fetched');
    floorDeliveryRows = allFd.filter((d) => {
      if (!floorEligibility.has(d?.store_id)) return false;
      const ef = floorEligibility.get(d.store_id);
      return !(ef && d.delivery_date < ef);
    });
  } catch (e) { console.warn('[squareGetCodData2] floor delivery fetch failed:', e?.message || e); }
  const uncollectedFloorCandidates = (floorDeliveryRows.length > 0 ? floorDeliveryRows : activeDeliveriesWithAmounts || []).filter((d) => {
    if (Number(d?.cod_total_amount_required || 0) <= 0) return false;
    if (d?.cod_confirmed_collected || confirmedCollectedDeliveryIds.has(d.id)) return false;
    if (['failed', 'cancelled'].includes(d?.status)) return false;
    if (d?.status === 'completed' && hasCardOrChequePayment(d)) return false; // card/cheque = collected by definition
    return true;
  });
  const txRetentionFloor = uncollectedFloorCandidates.length > 0
    ? uncollectedFloorCandidates.map((d) => String(d.delivery_date || '')).filter(Boolean).sort()[0]
    : formatLocalDate(new Date(Date.now() - Math.max(daysBack, 180) * 86400000));
  // Collected deliveries OLDER than the floor → purge their tx rows. Newer
  // collected rows stay (reference history). Missing date → purge (safe default).
  const isOlderThanFloor = (dateStr) => (!dateStr) || (String(dateStr) < txRetentionFloor);
  const allCollectedIds = new Set([...confirmedCollectedDeliveryIds]);
  for (const d of (activeDeliveriesWithAmounts || [])) {
    if (d?.cod_confirmed_collected) allCollectedIds.add(d.id);
  }
  // Out-of-window stamped deliveries found by the catalog cleanup pass above —
  // their SquareCatalogItems DB mirror rows purge exactly like in-window ones.
  for (const id of outOfWindowStampedIds) allCollectedIds.add(id);
  const collectedOldIds = new Set(Array.from(allCollectedIds).filter((did) => isOlderThanFloor(deliveryDateById.get(did))));
  console.log('[squareGetCodData2] tx retention floor:', { floor: txRetentionFloor, uncollectedCandidates: uncollectedFloorCandidates.length, collectedTotal: allCollectedIds.size, collectedOld: collectedOldIds.size });

  let purgedTxRows = 0, purgedCatalogRows = 0;
  // REFUND AFTER COLLECTION = UNCOLLECTED (owner rule Nov 18 2026). A COD whose
  // money was refunded on a LATER date is not collected any more: the refund voids
  // the ring, so the item must stay in the catalog and both Square pages must read
  // it as uncollected. A NEW collection that lands after the refund confirms it
  // again (that row keeps the delivery out of refundedDeliveryIds once it completes).
  for (const did of refundedDeliveryIds) {
    if (confirmedCollectedDeliveryIds.has(did)) continue;
    const row = (activeDeliveriesWithAmounts || []).find((d) => String(d?.id) === did);
    if (row?.cod_confirmed_collected) {
      await base44.asServiceRole.entities.Delivery.update(did, { cod_confirmed_collected: false, cod_confirmed_collected_at: '' }).catch(() => null);
      console.log('[squareGetCodData2] refund voided the collection — cleared stamp for', did);
    }
  }
  // Stamp THIS run's confirmed collections (durable evidence on the Delivery).
  // NO-OP WRITES WERE THE WS STORM (owner report Nov 18 2026): this loop re-stamped
  // every already-confirmed delivery with a fresh timestamp on every sync, so dozens
  // of unchanged deliveries broadcast to every device each run. Only write when the
  // stamp is actually missing.
  const stampRowById = new Map((activeDeliveriesWithAmounts || []).map((d) => [String(d?.id), d]));
  let stampedThisRun = 0;
  for (const did of confirmedCollectedDeliveryIds) {
    const row = stampRowById.get(String(did));
    if (row?.cod_confirmed_collected) continue; // already durable — skip write + broadcast
    await base44.asServiceRole.entities.Delivery.update(did, { cod_confirmed_collected: true, cod_confirmed_collected_at: new Date().toISOString() }).catch((e) => console.warn('[squareGetCodData2] flag stamp failed for', did, e?.message || e));
    stampedThisRun++;
  }
  console.log('[squareGetCodData2] fresh collected stamps:', stampedThisRun, 'of', confirmedCollectedDeliveryIds.size, 'confirmed');
  // ── MAKE REGISTER-PAID COLLECTION DURABLE (owner report Nov 23 2026) ──────
  // The register rang up Amanda Klymchuk's Oct 28 $10.64 COD on Nov 5 and the
  // sync matched it (matched_by abbr_store_match), but the delivery never got
  // cod_confirmed_collected. Every later run therefore treated it as uncollected,
  // re-created the catalog item, and the next match cancelled it again — the item
  // vanished over and over. Stamp it once here so the collected state is durable
  // and the backfill stops resurrecting it.
  let registerStamped = 0;
  for (const did of registerPaidDeliveryIds) {
    // The delivery may sit OUTSIDE this run's sync window (Oct 28 was: the wide
    // scan only looked back to Nov 17), so fetch it by id instead of requiring it
    // to be in stampRowById — otherwise the stamp silently never happens.
    const row = stampRowById.get(String(did))
      || await base44.asServiceRole.entities.Delivery.get(did).catch(() => null);
    if (!row || row.cod_confirmed_collected) continue;
    const at = registerPaidAt.get(String(did)) || new Date().toISOString();
    await base44.asServiceRole.entities.Delivery.update(did, { cod_confirmed_collected: true, cod_confirmed_collected_at: at })
      .then(() => { registerStamped++; })
      .catch((e) => console.warn('[squareGetCodData2] register stamp failed:', did, e?.message || e));
  }
  if (registerStamped > 0) console.log('[squareGetCodData2] register-paid stamps written:', registerStamped);
  // Purge rows for collected deliveries: tx rows only when older than the
  // floor; catalog mirror rows always (the live-catalog mirror replace in 5b
  // rebuilds the outstanding set).
  // OWNER FIX (Sep 29 2026): purge from the IN-MEMORY row sets instead of a
  // filter() call PER delivery — hundreds of per-delivery entity calls in one
  // chunk exhausted the entity API rate budget, so every LATER backfill chunk
  // failed its SquareTransaction.list call and returned a hollow "tx: 0"
  // response. Row snapshots are already in memory (existingTransactions,
  // existingCatalogDb), so resolve ids locally and issue deletes only.
  mark('stamps_done');
  const txIdsToPurge = new Set((existingTransactions || [])
    .filter((t) => t?.delivery_id && collectedOldIds.has(t.delivery_id) && t?.id)
    .map((t) => t.id));
  const catalogIdsToPurge = new Set((Array.isArray(existingCatalogDb) ? existingCatalogDb : [])
    .map(unwrapEntityRecord).filter((r) => r?.delivery_id && allCollectedIds.has(r.delivery_id) && r?.id)
    .map((r) => r.id));
  // OWNER SPEED FIX (Dec 12 2026). These two loops issued ONE entity DELETE per
  // row: hundreds of sequential round-trips that dominated the whole sync —
  // measured on a live run, 49.5 s of a 55.6 s call sat between
  // floor_rows_fetched and after_collected_purge, while the Square order fetch
  // itself took 1.7 s. Bulk deleteMany by id, chunked, with a per-id fallback if
  // a chunk is rejected (some deployments refuse an empty query; an id list is
  // the form clearRemoteLogs already runs in production).
  const purgeByIds = async (entity, ids, chunkSize = 100) => {
    const list = Array.from(ids || []);
    let deleted = 0;
    for (let i = 0; i < list.length; i += chunkSize) {
      const chunk = list.slice(i, i + chunkSize);
      try {
        const res = await entity.deleteMany({ id: chunk });
        deleted += Number(res?.deleted || 0) || chunk.length;
      } catch (e) {
        console.warn('[squareGetCodData2] bulk purge chunk failed, falling back to pooled per-id deletes:', e?.message || e);
        // Pooled, not serial: an unsupported deleteMany must not put the sync
        // back to hundreds of sequential round-trips. 8 at a time stays well
        // inside the entity rate budget the old per-delivery filter() calls
        // used to exhaust.
        const POOL = 8;
        for (let j = 0; j < chunk.length; j += POOL) {
          const slice = chunk.slice(j, j + POOL);
          const results = await Promise.all(slice.map((id) => entity.delete(id).then(() => true).catch(() => false)));
          deleted += results.filter(Boolean).length;
        }
      }
    }
    return deleted;
  };
  purgedTxRows = await purgeByIds(base44.asServiceRole.entities.SquareTransaction, txIdsToPurge);
  purgedCatalogRows = await purgeByIds(base44.asServiceRole.entities.SquareCatalogItems, catalogIdsToPurge);
mark('after_collected_purge');
    console.log('[squareGetCodData2] Collected-delivery DB purge (floor-scoped):', { collected: allCollectedIds.size, txRowsPurged: purgedTxRows, catalogRowsPurged: purgedCatalogRows });
  const preStampedIds = new Set((activeDeliveriesWithAmounts || [])
    .filter((d) => d?.cod_confirmed_collected && !confirmedCollectedDeliveryIds.has(d.id))
    .map((d) => d.id));

  // ── CRITICAL: strip deleted items out of catalogRecords ──────────────
  // catalogRecords was built in step 4 from the PRE-deletion liveCatalogItems
  // snapshot, so without this filter, every item we just deleted from Square
  // above would be written straight back into SquareCatalogItems (step 5b)
  // and returned to the frontend — undoing the deletion within the same
  // sync call. Filter by attempted deletion (not just confirmed deletedCatalogIds)
  // since a 404 during delete already means the object is gone in Square.
  let filteredCatalogRecords;
  if (isBackfillRun) {
    // Backfill chunks skip the Square catalog fetch entirely — return the
    // existing DB catalog mirror (minus anything deleted this run) so the
    // frontend's catalog replace stays a no-op rewrite of identical rows.
    const dbRows = (Array.isArray(existingCatalogDb) ? existingCatalogDb : []).map(unwrapEntityRecord).filter(Boolean);
    const seenObjIds = new Set();
    filteredCatalogRecords = [];
    for (const r of dbRows) {
      const objId = r?.square_catalog_object_id;
      if (attemptedDeleteObjectIds.has(objId)) continue;
      if (objId && seenObjIds.has(objId)) continue; // duplicate bookkeeping rows
      if (objId) seenObjIds.add(objId);
      filteredCatalogRecords.push(r);
    }
    console.log('[squareGetCodData2] Backfill run: catalog served from DB mirror (', filteredCatalogRecords.length, 'rows) — Square catalog fetch skipped');
  } else {
    filteredCatalogRecords = attemptedDeleteObjectIds.size > 0 ?
      catalogRecords.filter((cr) => !attemptedDeleteObjectIds.has(cr?.square_catalog_object_id)) :
      catalogRecords;
  }

  mark('catalog_cleanup_done');
  console.log('[squareGetCodData2] Cleanup done:', { deleted: deletedCatalogIds.length, dbCleaned: cleanupDbCount, elapsed: Date.now() - t0 });

  // ── 5c) Auto-create missing catalog items (drain the Reconcile backlog) ──
  // Backfill runs NEVER create catalog items: their job is to backfill tx
  // history into the IDB and refresh the Catalog/Transaction pages. Item
  // creation happens afterwards via Reconcile, once the full tx data is in
  // place (owner spec, Sep 26 2026).
  // Each Sync run also backfills catalog items for COD deliveries that should
  // have one but never got one (the event-driven syncSquareCods trigger missed
  // the transition — pre-trigger imports, completions done outside the
  // dashboard, sync timeouts). Mirrors the UI's "NEW CATALOG ITEMS" rule:
  // cod_total > 0, Square-configured store, not failed/cancelled/pending, not a
  // card-only completion (cards bypass Square), and no live catalog item or
  // existing SquareTransaction already linked by delivery_id.
  const deliveryNeedsCatalogItem = (d) => {
    if (isBackfillRun) return false;
    if (!d?.id || Number(d?.cod_total_amount_required || 0) <= 0) return false;
    if (d?.cod_confirmed_collected) return false; // confirmed collected at the register — never re-create
    // The register already holds a completed payment for this COD (see
    // registerPaidDeliveryIds) — re-creating the item is what made it vanish.
    if (registerPaidDeliveryIds.has(String(d.id))) return false;
    if (['failed', 'cancelled', 'pending'].includes(d?.status)) return false;
    if (d?.delivery_date && d.delivery_date > formatLocalDate(new Date())) return false;

    const store = (safeStores || []).find((s) => s?.id === d?.store_id);
    if (!store?.square_location_config_id) return false;
    const cfg = activeConfigById.get(store.square_location_config_id);
    if (!cfg?.square_location_id || cfg.status !== 'active') return false;
    const cps = Array.isArray(d?.cod_payments) ? d.cod_payments : [];
    const hasCardPayment = cps.some((p) => ['Debit', 'Credit', 'Cheque', 'Check', 'card', 'debit', 'credit', 'cheque', 'check'].includes(String(p?.type || '')) && Number(p?.amount || 0) > 0);
    if (d?.status === 'completed' && hasCardPayment) return false; // card bypasses Square catalog
    // Archived CODs (Square page Archive action) are written off — no catalog item, ever.
    if (cps.some((p) => ['Archived', 'archived'].includes(String(p?.type || '')) && Number(p?.amount || 0) > 0)) return false;
    return true;
  };
  // Only skip auto-create for deliveries that have an actual Square POS transaction
  // (has square_transaction_id — matched from a real Square order). Pending
  // transactions without a square_transaction_id are just our own bookkeeping
  // records from a prior catalog creation and may be stale.
  const existingTxDeliveryIds = new Set(
    (existingTransactions || [])
      .filter((t) => normalizeText(t?.delivery_id) && normalizeText(t?.square_transaction_id))
      .map((t) => normalizeText(t?.delivery_id))
      .filter(Boolean)
  );
  // Post-deletion state: liveCatalogItems is the PRE-deletion snapshot — items
  // deleted earlier in this run must NOT block their own recreation here.
  const liveCatalogDeliveryIds = new Set();
  for (const record of (filteredCatalogRecords || [])) {
    const did = normalizeText(record?.delivery_id);
    if (did) liveCatalogDeliveryIds.add(did);
  }
  // DUPLICATE-GUARD (Oct 6 2026, owner report: Emilen Brochu COD showed twice
  // in Uncollected — DB had 2 ACTIVE SquareCatalogItems rows for the same
  // delivery, VEP7... (empty description, created 17:36) and DTKQ...
  // (correct description, created 02:53 next cycle). Root cause: step 4's
  // delivery_id resolution for VEP7 depends on fuzzy name/amount/date-window
  // matching succeeding for THIS run — a transient miss (date-proximity edge,
  // live catalog pagination timing, etc.) leaves delivery_id null on that
  // record, liveCatalogDeliveryIds doesn't see the delivery as covered, and
  // this loop creates a brand-new item on top of the still-live original.
  // formatItemName() is deterministic per delivery (date+store-abbrev+patient
  // name), so an exact item-NAME collision in the live Square catalog is a
  // bulletproof duplicate signal independent of delivery_id resolution —
  // checked below before every create.
  const liveCatalogItemNames = new Set(
    (liveCatalogItems || []).map((i) => normalizeText(i?.item_data?.name).toLowerCase()).filter(Boolean)
  );
  const createdCatalogRecords = [];
  for (const d of (activeDeliveriesWithAmounts || [])) {
    if (!deliveryNeedsCatalogItem(d)) continue;
    if (existingTxDeliveryIds.has(d.id)) continue;
    if (liveCatalogDeliveryIds.has(d.id)) continue;
    if (collectedDeliveryIds.has(d.id)) continue; // collected this run (real order/card)
    try {
      const store = (safeStores || []).find((s) => s?.id === d?.store_id);
      const cfg = activeConfigById.get(store?.square_location_config_id);
      const locationId = cfg?.square_location_id || null;
      const pat = patientsById.get(d.patient_id);
      const epn = normalizeText(pat?.full_name || d?.patient_name) || `Delivery ${d.id.slice(-6)}`;
      const rsa = getPreferredStoreAbbreviation(store);
      const ac = Math.round(Number(d.cod_total_amount_required) * 100);
      const iname = formatItemName(d.delivery_date, rsa, epn);
      if (liveCatalogItemNames.has(normalizeText(iname).toLowerCase())) {
        console.warn('[squareGetCodData2] duplicate-guard: skipped auto-create for', d.id, '— live Square item already named', iname);
        continue;
      }
      const catItem = await squareFetch('/v2/catalog/batch-upsert', 'POST', accessToken, { idempotency_key: `codauto-${d.id}-${ac}-${Math.floor(Date.now() / 60000)}`, batches: [{ objects: [{ type: 'ITEM', id: `#item-${d.id}`, present_at_all_locations: false, present_at_location_ids: locationId ? [locationId] : [], item_data: { name: iname, description: `COD for ${epn} | Delivery ${d.id}`, is_taxable: true, product_type: 'REGULAR', variations: [{ type: 'ITEM_VARIATION', id: `#variation-${d.id}`, present_at_all_locations: false, present_at_location_ids: locationId ? [locationId] : [], item_variation_data: { name: 'Default', pricing_type: 'FIXED_PRICING', price_money: { amount: ac, currency: 'CAD' }, sellable: true, stockable: true } }] } }] }] });
      const createdItem = (catItem.objects || []).find((o) => o.type === 'ITEM') || null;
      if (createdItem?.id) {
        createdCatalogRecords.push({
          id: createdItem.id, square_catalog_object_id: createdItem.id, square_catalog_version: createdItem.version || null,
          item_name: iname, description: `COD for ${epn} | Delivery ${d.id}`, amount: ac / 100, amount_cents: ac,
          delivery_id: d.id, delivery_date: d.delivery_date, patient_id: pat?.id || d.patient_id || null,
          store_id: d.store_id, location_id: locationId, status: 'active',
        });
      }
    } catch (e) { console.warn('[squareGetCodData2] auto-create failed for', d.id, ':', e?.message); }
  }
  if (createdCatalogRecords.length > 0) {
    filteredCatalogRecords = [...filteredCatalogRecords, ...createdCatalogRecords];
    console.log('[squareGetCodData2] auto-created', createdCatalogRecords.length, 'missing catalog items, elapsed:', Date.now() - t0);
  }
  // SYNC STATUS UI (owner request Oct 9 2026 night): created items' names +
  // amounts for the "Adding [name - amount]" status line.
  const catalogCreatedDetail = (createdCatalogRecords || []).map((r) => ({ name: r.item_name, amount_cents: Math.round(Number(r.amount_cents || 0)) }));

  // ── 5b) Write transactions + catalog items to online DB ─────────────
  // Non-blocking: errors are caught so they never fail the sync. The IDB
  // write (handled by the frontend) is the primary data path; the online DB
  // is secondary, used for cross-device visibility and admin queries.
  const dbWriteErrors = [];
  try {
    // Floor-scoped: collected tx rows OLDER than the retention floor were purged
    // in 5a and must not be rebuilt; collected rows NEWER than the floor are kept
    // as reference history and ARE written.
    const writableTxToCreate = txToCreate.filter((op) => !(op?.data?.delivery_id && collectedOldIds.has(op.data.delivery_id)));
    const writableTxToUpdate = txToUpdate.filter((op) => !(op?.data?.delivery_id && collectedOldIds.has(op.data.delivery_id)));
    if (writableTxToCreate.length > 0) {
      await batchWriteEntities(base44.asServiceRole.entities.SquareTransaction, writableTxToCreate);
      mark('tx_db_written');
      console.log('[squareGetCodData2] DB: created', writableTxToCreate.length, 'transactions');
    }
    if (writableTxToUpdate.length > 0) {
      await batchWriteEntities(base44.asServiceRole.entities.SquareTransaction, writableTxToUpdate);
      console.log('[squareGetCodData2] DB: updated', writableTxToUpdate.length, 'transactions');
    }
  } catch (e) { dbWriteErrors.push({type:'transactions', error: e?.message || String(e)}); console.warn('[squareGetCodData2] DB transaction write failed:', e?.message); }

  if (isBackfillRun) {
    console.log('[squareGetCodData2] Backfill run: catalog DB mirror writes skipped (no changes to apply)');
  } else try {
    // Build catalog upsert operations: update existing, create new
    const existingCatalogByObjId = new Map();
    for (const r of (Array.isArray(existingCatalogDb) ? existingCatalogDb : []).map(unwrapEntityRecord).filter(Boolean)) {
      if (r?.square_catalog_object_id) existingCatalogByObjId.set(r.square_catalog_object_id, r);
    }
    const catalogOps = [];
    for (const cr of filteredCatalogRecords) {
      const existing = existingCatalogByObjId.get(cr.square_catalog_object_id);
      if (existing) {
        // Safety net: preserve existing delivery_id if the new one is null.
        // Step 4's matchDeliveryForItem can fail for items with fallback patient
        // names, producing null delivery_id. Overwriting a correctly-set
        // delivery_id to null breaks the frontend's catalogDeliveryIds link
        // check and causes infinite re-creation loops.
        if (!cr.delivery_id && existing.delivery_id) cr.delivery_id = existing.delivery_id;
        if (!cr.patient_id && existing.patient_id) cr.patient_id = existing.patient_id;
        const changed = existing.item_name !== cr.item_name || existing.amount !== cr.amount || existing.delivery_id !== cr.delivery_id || existing.status !== cr.status;
        if (changed) catalogOps.push({ type: 'update', id: existing.id, data: cr });
      } else {
        catalogOps.push({ type: 'create', data: cr });
      }
    }
    // Mirror replace: delete every DB row that is NOT in the live catalog set
    // (stale orphans, duplicates, pre-stamp leftovers). The entity then mirrors
    // the Square catalog exactly — a small set (<50), never an append-only log.
    const keepObjectIds = new Set(filteredCatalogRecords.map((cr) => cr?.square_catalog_object_id).filter(Boolean));
    const existingRows = (Array.isArray(existingCatalogDb) ? existingCatalogDb : []).map(unwrapEntityRecord).filter(Boolean);
    const deleteOps = [];
    const seenObjIds = new Set();
    for (const r of existingRows) {
      if (!r?.square_catalog_object_id) { deleteOps.push(r.id); continue; }
      if (!keepObjectIds.has(r.square_catalog_object_id)) { deleteOps.push(r.id); continue; }
      // Duplicate rows for the same live object: keep the first, drop the rest.
      if (seenObjIds.has(r.square_catalog_object_id)) { deleteOps.push(r.id); continue; }
      seenObjIds.add(r.square_catalog_object_id);
    }
    if (deleteOps.length > 0) {
      for (let di = 0; di < deleteOps.length; di += 50) {
        await Promise.all(deleteOps.slice(di, di + 50).map((id) => base44.asServiceRole.entities.SquareCatalogItems.delete(id).catch(() => null)));
      }
      console.log('[squareGetCodData2] DB: mirror-replaced — deleted', deleteOps.length, 'stale catalog rows');
    }
    if (catalogOps.length > 0) {
      await batchWriteEntities(base44.asServiceRole.entities.SquareCatalogItems, catalogOps);
      mark('catalog_db_written');
      console.log('[squareGetCodData2] DB: wrote', catalogOps.length, 'catalog items');
    }
  } catch (e) { dbWriteErrors.push({type:'catalog', error: e?.message || String(e)}); console.warn('[squareGetCodData2] DB catalog write failed:', e?.message); }

  // ── 6) Return everything in one response ────────────────────────────
  // Full DB-mirror tx list: this run's built records PLUS retained DB rows
  // back to the retention floor, minus purged ones. The frontend replace-saves
  // its IDB from this list, so every device mirrors the DB exactly.
  const txResponseKey = (t) => `${normalizeText(t?.square_transaction_id)}::${normalizeText(t?.raw_square_data?.line_item_uid)}`;
  const mergedTxRecords = [];
  const seenTxKeys = new Set();
  for (const t of (transactionRecords || [])) {
    if (t?.delivery_id && collectedOldIds.has(t.delivery_id)) continue;
    const k = txResponseKey(t);
    if (k !== '::' && seenTxKeys.has(k)) continue;
    if (k !== '::') seenTxKeys.add(k);
    mergedTxRecords.push(t);
  }
  for (const t of (existingTransactions || [])) {
    if (!t || !normalizeText(t?.square_transaction_id)) continue; // bookkeeping rows stay DB-only
    if (t?.delivery_id && collectedOldIds.has(t.delivery_id)) continue;
    const k = txResponseKey(t);
    if (seenTxKeys.has(k)) continue;
    seenTxKeys.add(k);
    mergedTxRecords.push(t);
  }
  mark('tx_mirror_built');
  console.log('[squareGetCodData2] merged tx response:', { built: transactionRecords.length, retainedDb: mergedTxRecords.length, floor: txRetentionFloor });
  // Failed deliveries are excluded from strippedDeliveries — they are exempt from
  // the Deliveries tab list, Reconcile flow, and Square Catalog update path.
  const strippedDeliveries = activeDeliveriesWithAmounts.map((d) => ({ id: d?.id, delivery_id: d?.delivery_id, delivery_date: d?.delivery_date, status: d?.status, cod_total_amount_required: d?.cod_total_amount_required, cod_payments: d?.cod_payments, store_id: d?.store_id, patient_id: d?.patient_id, driver_id: d?.driver_id, driver_name: d?.driver_name, delivery_notes: d?.delivery_notes, cod_confirmed_collected: d?.cod_confirmed_collected || false }));

  mark('complete');
  console.log('[squareGetCodData2] COMPLETE, elapsed:', Date.now() - t0, 'ms');

  // Diagnostic mode (speed spec, Sep 30 2026): timingsOnly runs the ENTIRE sync
  // pipeline (Square fetches, matching, cleanup, DB writes) but returns just
  // the stage timings + row counts — so one direct call shows exactly where the
  // sync minute goes without transferring the multi-hundred-KB data payload.
  if (payload?.timingsOnly === true) {
    return {
      success: true,
      timings,
      counts: {
        deliveries: (strippedDeliveries || []).length,
        catalogRecords: (filteredCatalogRecords || []).length,
        transactionRecords: (mergedTxRecords || []).length,
        deletedCatalogIds: (deletedCatalogIds || []).length,
        retainedTxDbRows: (existingTransactions || []).length,
      },
    };
  }

  return {
    success: true,
    timings,
    deliveries: strippedDeliveries,
    shouldRefreshDeliveries: refreshDeliveries,
    deliverySyncWindow: { startDate: formatLocalDate(new Date(Date.now() - daysBack * 86400000)), endDate: formatLocalDate(new Date()), daysBack, refreshedAt: refreshDeliveries ? new Date().toISOString() : null },
    catalogRecords: filteredCatalogRecords,
    transactionRecords: mergedTxRecords,
    txRetentionFloor,
    txListLoaded,
    deletedCatalogIds,
    catalogCreated: catalogCreatedDetail,
    catalogDeleted: catalogDeletedDetail,
    cleanupDbCount,
    collectedPurge: { deliveries: confirmedCollectedDeliveryIds.size, transactions: purgedTxRows, catalogRows: purgedCatalogRows },
    locationConfigs: safeConfigs,
    locationIds,
    dbWriteErrors,
  };
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const payload = await req.json().catch(() => ({}));
    return Response.json(await handleGetCodData(base44, payload));
  } catch(error) {
    const status = error?.status || 500;
    console.error('[squareGetCodData2] ERROR:', error?.message || error);
    return Response.json({ error: error?.message || 'Internal Server Error' }, { status });
  }
});