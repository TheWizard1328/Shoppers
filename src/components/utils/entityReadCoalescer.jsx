/**
 * entityReadCoalescer — collapse duplicate entity READS into one request.
 *
 * WHY (owner request Nov 16 2026, from the hourly error digest):
 *   The dominant error signature was `entity_list` 429s — 210 calls / 60s.
 *   Nothing was actually wrong with the app's read logic; it just asked the
 *   same questions many times in the same second. A single dashboard mount has
 *   several independent consumers (AppDataContext, smart refresh, priority
 *   sync, badges, panels) that all list/filter the same entity within a few
 *   hundred milliseconds, and each preview tab repeats the whole set. Every one
 *   of those was a separate HTTP request against the rate limit.
 *
 * WHAT THIS DOES:
 *   1. IN-FLIGHT DEDUPE (always on, zero staleness): identical read calls that
 *      overlap in time share one promise. This is the big win — the extra calls
 *      were concurrent, not sequential.
 *   2. SHORT TTL (default 4s): a completed read is reused for a moment so a
 *      burst of consumers settling right after a render does not each re-ask.
 *   3. MUTATION INVALIDATION: any create/update/delete/bulk* call clears the
 *      cached reads of THAT entity immediately, so a read that follows a write
 *      always goes to the server. Writes are never cached, never deduped, never
 *      delayed.
 *   4. READ BUDGET (owner request Dec 19 2026): a rolling count of the reads that
 *      reached the server in the last minute. Above a soft cap (150 of the
 *      platform's 210), a read that already has a recent answer is served from it
 *      instead of spending another request, so a page that keeps asking the same
 *      questions stops eating the budget and what is left goes to new reads.
 *      Bounded staleness, and a read with no recent answer always goes through.
 *   5. STALE-ON-RATE-LIMIT (owner report Dec 18 2026): when a read fails with a
 *      429 and the same read succeeded recently, the last good value is served
 *      (up to 5 minutes) instead of throwing. A rate limit then costs freshness,
 *      not a broken panel or a retry storm.
 *   6. PER-DEVICE SHARE + 429 BACKOFF (owner report Dec 21 2026): "why am I
 *      getting all these bloody rate limit errors all of a sudden this morning".
 *      The platform's 210 reads/60s cap is per CALLER, and every device and tab
 *      signed in as the same user draws on that one budget. The old 150/device
 *      allowance was safe for one machine and guaranteed an overflow once six or
 *      seven of the owner's devices ran at once: measured that morning, 60
 *      rate-limit errors, 59 of them his own login spread over eight devices
 *      (desktop editor 20, tablet 12, phone 10, iOS test phone 9, desktop PWA 6,
 *      laptop 1), and the entities rejected were always the small tail ones
 *      (UserSettings, CyclingLocation, AppSettings) because the budget was
 *      already spent when they asked. Each device now takes a third of the cap,
 *      and a real 429 halves this device's allowance for 90s, so competition
 *      between devices costs freshness instead of an error storm.
 *   7. LONGER TTL FOR CONFIG (owner request Dec 21 2026): "a reload stops
 *      costing twenty reads". Settings, cities, companies, notification
 *      templates and the logging switches are read by several consumers on every
 *      boot and change only when an admin edits them, so they get a one-minute
 *      TTL instead of four seconds. Writes still invalidate their own entity
 *      instantly, and a settings save through a backend function flushes
 *      everything, so an edit is never served from cache.
 *
 * OWNER REPORT (Dec 18 2026): "the desktop hit the API cap reading Square ledger
 * data". The digest showed entity_list 429s on three devices at once (Desktop /
 * SquareLedgerEntry, Tablet / Delivery, Phone / Payroll) against the platform's
 * 210 requests per 60s per caller. The amplifier was invalidation, not the read
 * logic: EVERY write cleared the ENTIRE cache, and this app writes constantly on
 * every device — RemoteLogEntry batches every 15s, AppUser GPS fixes every few
 * seconds while a driver is on duty, delivery transitions, AppSettings stamps.
 * So the 4s TTL was being wiped before it could ever help, and every consumer
 * re-read from the server each time. Writes now invalidate only their own
 * entity; a caller that knows a write changes another entity's answer calls
 * invalidateEntityReads() (already exported) for the full flush.
 *
 * Subscriptions, singletons and anything that is not a read pass straight
 * through untouched, and errors are never cached (a failed read is dropped so
 * the next caller retries for real).
 *
 * 8. INDEXEDDB FIRST (owner spec Dec 22 2026): "we do need to get the reads to the
 *    offline DB first. with WS and background syncs to do the work to keep the IDB
 *    updated. There are still way too many Rate limits happening every time the app
 *    loads." The in-memory cache above starts EMPTY on every reload, so the boot
 *    wave still spent the whole read budget each time. Every successful read of a
 *    cacheable entity is now also written to IndexedDB under a signature of the
 *    exact question (localFirstReads.jsx), and a later boot answers that question
 *    from disk instead of spending an entity_list call. Freshness comes from the
 *    app's own WS/background-sync events and from writes, which drop the stored
 *    answer for that entity; a verification read (withFreshEntityReads) and any
 *    read issued after a write never see a stored answer.
 */

import {
  isLocalFirstEntity,
  buildLocalReadKey,
  readLocalAnswer,
  saveLocalAnswer,
  invalidateLocalEntity,
  invalidateAllLocalAnswers,
  invalidateOperationalAnswers,
  installLocalReadInvalidation,
} from './localFirstReads';

const READ_METHODS = new Set([
  'list',
  'filter',
  'get',
  'getById',
  'find',
  'query',
  'count',
  'aggregate',
]);

const MUTATION_PREFIXES = [
  'create',
  'update',
  'delete',
  'bulkCreate',
  'bulkUpdate',
  'bulkDelete',
  'set',
  'increment',
];

const isMutation = (name) =>
  MUTATION_PREFIXES.some((prefix) => name === prefix || name.startsWith(prefix + 'By') || name.startsWith(prefix + 'Many'));

// Deterministic key: objects are stringified with sorted keys so two callers
// passing { a, b } and { b, a } land on the same entry.
const stableKey = (value, depth = 0) => {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return JSON.stringify(value);
  if (depth > 4) return '[deep]';
  if (Array.isArray(value)) return `[${value.map((v) => stableKey(v, depth + 1)).join(',')}]`;
  if (value instanceof Date) return `date:${value.getTime()}`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${k}:${stableKey(value[k], depth + 1)}`).join(',')}}`;
};

// ── FORCED FRESH READS (owner report Dec 14 2026) ───────────────────────────
// Callers that must see the effect of a write they know just happened (an
// accept/transition verification, a post-commit check) call this before reading.
// The cache clears, so the next read hits the server instead of a 4s-old entry.
let installedInvalidate = null;
export function invalidateEntityReads() {
  try { installedInvalidate?.(); } catch (_) {}
  // An explicit "the next read must see the server" also empties the on-disk answers.
  try { invalidateAllLocalAnswers(); } catch (_) {}
}

// While this runs, entity reads skip the cache entirely (no TTL hit, no
// in-flight share) so a verification can never be answered by an entry that was
// captured before the write it is checking. Used by the Accept All transition
// verification: clearing the cache is not enough on its own if another consumer
// re-populates it in the same tick.
let bypassDepth = 0;
export async function withFreshEntityReads(fn) {
  bypassDepth += 1;
  try { return await fn(); } finally { bypassDepth -= 1; }
}

export function installEntityReadCoalescer(base44, options = {}) {
  if (!base44 || !base44.entities) return () => {};
  if (base44.__entityReadCoalescerInstalled) return base44.__entityReadCoalescerTeardown || (() => {});

  // OWNER REPORT (Dec 22 2026, 11:36): "I'm still getting a ton of rate limiters
  // whenever the app reloads." The in-memory TTL was FOUR SECONDS, so every refresh
  // cycle more than four seconds apart asked the server the same question again -
  // the refund banner's two Delivery filters alone were asked 80 and 78 times in one
  // minute (measured in the device log). A write to an entity still clears that
  // entity's answers immediately (see invalidateEntity below), and the app's own WS
  // events invalidate too, so holding a settled read for a minute cannot show stale
  // data after a change - it only stops the same question being re-asked.
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : 60_000;
  // Rarely changing config entities (see note 7 above): read on every boot by
  // several consumers, edited only by an admin. One minute instead of four
  // seconds, and a write to the entity still clears it immediately.
  const CONFIG_TTL_ENTITIES = new Set([
    'AppSettings',
    'City',
    'Company',
    'NotificationTemplate',
    'UserSettings',
    'CyclingLocation',
    'RemoteLoggingSettings',
  ]);
  const configTtlMs = Number.isFinite(options.configTtlMs) ? options.configTtlMs : 60_000;
  const ttlFor = (entityName) => (CONFIG_TTL_ENTITIES.has(entityName) ? Math.max(ttlMs, configTtlMs) : ttlMs);
  const maxEntries = Number.isFinite(options.maxEntries) ? options.maxEntries : 400;
  // How long a last-good value may stand in for a read that is being rate
  // limited. Long enough to ride out a 60s window, short enough that nobody is
  // looking at yesterday's numbers.
  const staleMaxMs = Number.isFinite(options.staleMaxMs) ? options.staleMaxMs : 5 * 60_000;
  // Last-good values are held far longer than the 4s TTL, so they are capped
  // much tighter: a handful of recent answers is all a 429 fallback ever needs,
  // and this must never grow into a second copy of the table in memory.
  const maxLastGood = Number.isFinite(options.maxLastGood) ? options.maxLastGood : 80;

  /** key -> { promise, expires } */
  const cache = new Map();
  /** key -> { value, at } — last successfully settled read, for stale-on-429. */
  const lastGood = new Map();
  const stats = { coalesced: 0, cached: 0, misses: 0, invalidations: 0, entityInvalidations: 0, servedStale: 0, budgetServed: 0, localServed: 0 };

  // ── READ BUDGET (owner request Dec 19 2026) ───────────────────────────────
  // "find what keeps re-reading the same records on that machine and slow it down."
  //
  // The platform allows 210 entity_list calls per 60s per caller, and one Square
  // Balances refresh pass is expensive: its helpers page WHOLE tables (Delivery and
  // SquareLedgerEntry in 500-row skips) so a single pass can be 15-25 requests, and
  // a few passes a minute (config stamp, ledger stamp, delivery events, plus the
  // dashboard open in another tab of the same machine) crosses the cap. Once over,
  // every further read failed and the 429 fallback served whatever it had.
  //
  // This counts the reads that actually reach the server in a rolling minute. Above
  // the soft cap, a read that has a recent good answer is served from that answer
  // instead of being sent, so a page that keeps asking the SAME questions stops
  // spending budget on them and the budget left over goes to genuinely new reads.
  // Bounded staleness (budgetMaxAgeMs, well under the 429 fallback's 5 minutes), and
  // reads with no recent answer always go through, so nothing new is ever blocked.
  const budgetWindowMs = 60_000;
  // Per-DEVICE share of the platform's per-caller 210/60s cap (see note 6 above).
  // Three devices coexist inside the cap; the adaptive backoff below covers the
  // fourth and beyond instead of letting them fight.
  const budgetSoftBase = Number.isFinite(options.budgetSoft) ? options.budgetSoft : 70;
  const budgetMaxAgeMs = Number.isFinite(options.budgetMaxAgeMs) ? options.budgetMaxAgeMs : 90_000;
  // A 429 is proof the caller-wide cap is spent, whatever this device believes.
  // Each one halves this device's allowance for 90s, so a machine competing with
  // five others stops spending inside the window rather than earning errors.
  let penaltyUntil = 0;
  let penaltyFactor = 1;
  const effectiveSoft = (now) => {
    if (now > penaltyUntil) {
      if (penaltyFactor !== 1) penaltyFactor = 1;
      return budgetSoftBase;
    }
    return Math.max(12, Math.round(budgetSoftBase * penaltyFactor));
  };
  const noteRateLimit = (now) => {
    penaltyFactor = Math.max(0.25, penaltyFactor * 0.5);
    penaltyUntil = now + 90_000;
  };
  /** timestamps of reads that went to the server */
  const readStamps = [];
  /** key -> count inside the current window (diagnostics only) */
  const windowRepeats = new Map();
  const trimWindow = (now) => {
    while (readStamps.length && now - readStamps[0] > budgetWindowMs) readStamps.shift();
  };
  const noteServerRead = (key, now) => {
    readStamps.push(now);
    trimWindow(now);
    windowRepeats.set(key, (windowRepeats.get(key) || 0) + 1);
  };
  let lastBudgetWarnAt = 0;
  const warnBudgetHot = (key, count, ageMs) => {
    const now = Date.now();
    if (now - lastBudgetWarnAt < 60_000) return;
    lastBudgetWarnAt = now;
    const top = Array.from(windowRepeats.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k, n]) => {
        const [ent, method, ...rest] = k.split('|');
        const args = (rest.join('|') || '').slice(0, 44);
        return `${ent}.${method}(${args}) x${n}`;
      })
      .join(', ');
    console.warn(`[entityReadCoalescer] read budget hot — ${count} reads in 60s; serving the last good ${key.split('|')[0]} read (${Math.round(ageMs / 1000)}s old); top repeats: ${top}`);
    windowRepeats.clear();
  };

  const invalidateAll = () => {
    cache.clear();
    // A forced flush means "the next read must see the server", so the last-good
    // copies go too: the read budget (below) answers repeats from those, and
    // leaving them behind would let a post-write read be served a pre-write value.
    lastGood.clear();
    stats.invalidations += 1;
    // The stored answers in IndexedDB are handled by the caller: a forced flush
    // (invalidateEntityReads) drops them all, while the function-invoke path drops
    // only the operational ones (see invalidateAfterFunction).
  };
  installedInvalidate = invalidateAll;

  // A write to ONE entity must not throw away every other entity's cached read:
  // RemoteLogEntry and AppUser location writes happen every few seconds and were
  // flushing the whole cache each time.
  const invalidateEntity = (entityName) => {
    const prefix = `${entityName}|`;
    let dropped = 0;
    for (const key of Array.from(cache.keys())) {
      if (key.startsWith(prefix)) { cache.delete(key); dropped += 1; }
    }
    for (const key of Array.from(lastGood.keys())) {
      if (key.startsWith(prefix)) lastGood.delete(key);
    }
    // Same rule for the on-disk answers of this entity (see note 8).
    invalidateLocalEntity(entityName);
    stats.entityInvalidations += 1;
    return dropped;
  };

  const isRateLimitError = (error) => {
    if (!error) return false;
    const status = error.status || error.response?.status || error.statusCode;
    if (Number(status) === 429) return true;
    return /rate[\s_-]?limit|too many requests|\b429\b/i.test(String(error.message || error));
  };

  const rememberGood = (key, value) => {
    lastGood.set(key, { value, at: Date.now() });
    if (lastGood.size <= maxLastGood) return;
    const now = Date.now();
    for (const [k, v] of lastGood) {
      if (!v || now - v.at > staleMaxMs) lastGood.delete(k);
    }
    // Still over budget: drop oldest insertions (Map keeps insertion order).
    while (lastGood.size > maxLastGood) {
      const oldest = lastGood.keys().next();
      if (oldest.done) break;
      lastGood.delete(oldest.value);
    }
  };

  const staleWarned = new Map();
  const warnServedStale = (key, ageMs) => {
    const now = Date.now();
    if ((staleWarned.get(key) || 0) > now - 60_000) return;
    staleWarned.set(key, now);
    console.warn(`[entityReadCoalescer] rate limited — serving the last good ${key.split('|')[0]} read (${Math.round(ageMs / 1000)}s old) instead of failing`);
  };

  const prune = () => {
    if (cache.size <= maxEntries) return;
    const now = Date.now();
    for (const [key, entry] of cache) {
      if (!entry || entry.expires <= now) cache.delete(key);
    }
    // Still over budget: drop oldest insertions (Map keeps insertion order).
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  };

  const coercePromise = (result) => (result && typeof result.then === 'function' ? result : Promise.resolve(result));

  const makeWrappedEntity = (entityName, entity) =>
    new Proxy(entity, {
      get(target, prop, receiver) {
        const original = Reflect.get(target, prop, receiver);
        if (typeof prop !== 'string' || typeof original !== 'function') return original;

        const isRead = READ_METHODS.has(prop);
        const isWrite = isMutation(prop);

        return (...args) => {
          if (isWrite) {
            // Writes always hit the server, and they make THIS entity's cached
            // reads stale (see the Dec 18 2026 note above: clearing everything
            // here is what kept the read rate at the 210/min cap).
            const result = original.apply(target, args);
            invalidateEntity(entityName);
            return result;
          }

          if (!isRead) return original.apply(target, args);
          // Verification reads (see withFreshEntityReads) always hit the server.
          if (bypassDepth > 0) { stats.misses += 1; return coercePromise(original.apply(target, args)); }

          const key = `${entityName}|${prop}|${stableKey(args)}`;
          const now = Date.now();
          const hit = cache.get(key);
          if (hit && hit.expires > now) {
            // In flight or still inside its TTL: the caller shares the same promise.
            if (hit.settled) stats.cached += 1; else stats.coalesced += 1;
            return hit.promise;
          }
          if (hit) cache.delete(key);

          // ── INDEXEDDB FIRST (owner spec Dec 22 2026, see note 8) ───────────
          // Before spending a request: is this exact question already answered on
          // disk from an earlier session? The stored answer is dropped whenever the
          // entity is written or a WS update lands, so this is the sync's data, not
          // a second copy that has to be "confirmed" by re-reading the server.
          const localEligible = isLocalFirstEntity(entityName) && (prop === 'list' || prop === 'filter');
          const localKey = localEligible ? buildLocalReadKey(entityName, prop, args) : null;
          const holder = {};
          const runServerRead = () => {
            // Over budget: answer a repeat read from its recent good value instead
            // of spending another request on a question already answered this minute.
            trimWindow(Date.now());
            if (readStamps.length >= effectiveSoft(Date.now())) {
              const good = lastGood.get(key);
              if (good && Date.now() - good.at <= budgetMaxAgeMs) {
                stats.budgetServed += 1;
                warnBudgetHot(key, readStamps.length, Date.now() - good.at);
                return Promise.resolve(good.value);
              }
            }
            return coercePromise(original.apply(target, args)).then(
              (value) => {
                rememberGood(key, value);
                noteServerRead(key, Date.now());
                // Keep the answer on disk so the next boot costs no read at all.
                if (localKey) saveLocalAnswer(localKey, entityName, value);
                return value;
              },
              (error) => {
              // Never cache a failure — the next caller must retry for real.
              if (holder.entry && cache.get(key) === holder.entry) cache.delete(key);
              // …unless the failure is a rate limit and we have a recent good
              // answer for the exact same read. Failing here would blank a panel
              // AND invite an immediate retry into the same closed window.
              if (isRateLimitError(error)) {
                // A 429 still spent a request against the caller-wide cap, so it
                // counts toward this device's window too: otherwise a device in a
                // storm keeps firing because only successes were being counted.
                noteRateLimit(Date.now());
                noteServerRead(key, Date.now());
                const good = lastGood.get(key);
                if (good && Date.now() - good.at <= staleMaxMs) {
                  stats.servedStale += 1;
                  warnServedStale(key, Date.now() - good.at);
                  return good.value;
                }
              }
                throw error;
              }
            );
          };

          const promise = (localKey
            ? readLocalAnswer(localKey, entityName).then((localValue) => {
                if (localValue) {
                  stats.localServed += 1;
                  // Seed the in-memory cache too, so the rest of this session's
                  // repeats are as cheap as they are for a server answer.
                  rememberGood(key, localValue);
                  return localValue;
                }
                return runServerRead();
              })
            : runServerRead()
          );

          const entry = { promise, settled: false, expires: now + ttlFor(entityName) };
          holder.entry = entry;
          cache.set(key, entry);
          // The TTL restarts when the call settles, so a burst that piles up behind one
          // slow read all lands on that single result instead of firing again after it.
          promise.then(
            () => {
              if (cache.get(key) === entry) {
                entry.settled = true;
                entry.expires = Date.now() + ttlFor(entityName);
              }
            },
            () => {}
          );
          stats.misses += 1;
          prune();
          return promise;
        };
      },
    });

  // A frozen / non-extensible entities object cannot be proxied for reads: the Proxy
  // get trap would have to return the exact property value. Bail out cleanly instead of
  // throwing a TypeError on every entity access.
  try {
    if (!Object.isExtensible(base44.entities)) {
      base44.__entityReadCoalescerSkipped = true;
      return () => {};
    }
  } catch {}

  const wrappedByEntity = new Map();
  const wrapOnce = (name, value) => {
    if (wrappedByEntity.has(name)) return wrappedByEntity.get(name);
    const wrapped = makeWrappedEntity(name, value);
    wrappedByEntity.set(name, wrapped);
    return wrapped;
  };

  const entitiesProxy = new Proxy(base44.entities, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || !value || typeof value !== 'object') return value;
      const wrapped = wrapOnce(prop, value);
      // Cache the wrapped entity so identity is stable for React deps. The SDK may hand
      // back a frozen or accessor-only object, so a failed defineProperty must never
      // break boot - the proxy still returns the wrapper for this access.
      try {
        Object.defineProperty(target, prop, { value: wrapped, configurable: true, writable: true, enumerable: true });
      } catch {}
      return wrapped;
    },
  });

  let installed = false;
  try {
    base44.entities = entitiesProxy;
    installed = base44.entities === entitiesProxy;
  } catch {
    installed = false;
  }
  if (!installed) {
    // Fallback: wrap each known entity in place when the entities object itself is
    // read-only. Only reached on a host that freezes the SDK object.
    try {
      Object.keys(base44.entities || {}).forEach((name) => {
        const value = base44.entities[name];
        if (!value || typeof value !== 'object') return;
        try {
          Object.defineProperty(base44.entities, name, {
            value: wrapOnce(name, value), configurable: true, writable: true, enumerable: true,
          });
          installed = true;
        } catch {}
      });
    } catch {}
  }
  if (!installed) base44.__entityReadCoalescerSkipped = true;
  base44.__entityReadCoalescerInstalled = true;
  // WS / background-sync events drop the stored answers they just made stale.
  installLocalReadInvalidation();

  // ── BACKEND FUNCTIONS ARE WRITES (owner report Dec 14 2026) ───────────────
  // The transition/accept path writes through base44.functions.invoke
  // ('bulkUpdateDeliveries', silent) because a function can do one service-role
  // commit with no WebSocket storm. The proxy above only sees ENTITY methods, so
  // that write never cleared this cache: the verification read that followed
  // reused a pre-write entry, saw all nine Callingwood stops still 'pending',
  // retried inside the same 4s window (so it kept reading the same stale rows),
  // and aborted Accept All before the optimizer, the polylines and the pickup
  // notes could run — while the server had in_transit from 18:14:30. Any
  // function call can write, so clear reads whenever one settles, success or
  // failure (a function can write and then fail to answer).
  try {
    const fnApi = base44.functions;
    const originalInvoke = fnApi?.invoke;
    if (typeof originalInvoke === 'function' && fnApi.__readCacheInvalidating !== true) {
      // A function call clears the IN-MEMORY cache entirely (unchanged: it may have
      // written anything). On disk it only drops the operational answers — a function
      // never edits AppSettings/City/Company/Store, and wiping those on every invoke
      // would empty the cache before the next boot could ever use it.
      const invalidateAfterFunction = () => {
        invalidateAll();
        invalidateOperationalAnswers();
      };
      const wrappedInvoke = function (...args) {
        const result = originalInvoke.apply(fnApi, args);
        if (result && typeof result.then === 'function') {
          return result.then(
            (value) => { invalidateAfterFunction(); return value; },
            (error) => { invalidateAfterFunction(); throw error; },
          );
        }
        invalidateAfterFunction();
        return result;
      };
      try {
        Object.defineProperty(fnApi, '__readCacheInvalidating', { value: true, configurable: true });
        fnApi.invoke = wrappedInvoke;
      } catch (_) {
        try { base44.functions = { ...fnApi, invoke: wrappedInvoke, __readCacheInvalidating: true }; } catch (_) {}
      }
    }
  } catch (_) {}

  const teardown = () => {
    base44.entities = entitiesProxy; // proxy is inert once flags are cleared
    base44.__entityReadCoalescerInstalled = false;
  };
  base44.__entityReadCoalescerTeardown = teardown;
  base44.__entityReadCoalescerStats = () => ({ ...stats, cacheSize: cache.size, lastGoodSize: lastGood.size });
  base44.__entityReadCoalescerInvalidate = invalidateAll;

  return teardown;
}

export default installEntityReadCoalescer;
