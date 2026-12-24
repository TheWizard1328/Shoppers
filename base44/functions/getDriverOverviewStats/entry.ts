import { createClientFromRequest } from 'npm:@base44/sdk@0.8.23';

const isNotFoundError = (error) => error?.status === 404 || error?.response?.status === 404 || String(error?.message || '').toLowerCase().includes('not found');

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();

    if (!user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { year, storeIds, companyIds, forceRefresh = false } = await req.json();

    // ── COMPANY SCOPE (owner report Dec 23 2026): "the driver stats on the cards for
    // other companies than the selected one." The Routes page scoped its card LIST by
    // company, but each card prefers these backend numbers, and this function only
    // ever knew about storeIds (a dispatcher filter) — an admin got stats computed
    // over every company's deliveries. companyIds now narrows the calculation the
    // same way the client does: company_id is authoritative, store_id is the fallback
    // for rows that carry no company stamp.
    const companyIdList = (Array.isArray(companyIds) ? companyIds : []).map(String).filter(Boolean);
    const storeIdList = (Array.isArray(storeIds) ? storeIds : []).map(String).filter(Boolean);
    const companySet = new Set(companyIdList);
    const storeSet = new Set(storeIdList);
    const scopeActive = companySet.size > 0 || storeSet.size > 0;
    const inScope = (delivery) => {
      if (!scopeActive) return true;
      if (!delivery) return false;
      if (companySet.size > 0 && delivery.company_id) return companySet.has(String(delivery.company_id));
      if (storeSet.size > 0 && delivery.store_id) return storeSet.has(String(delivery.store_id));
      // No stamp and no store to test: only an unscoped request keeps it.
      return false;
    };

    console.log('📊 [getDriverOverviewStats] Params:', {
      year,
      storeIds: storeIdList.length,
      companyIds: companyIdList.length
    });

    // CRITICAL: Check cache first to avoid recalculating (unless force refresh)
    // The cache key carries the company scope too, so an all-companies payload can
    // never be served for a single-company request (and vice versa).
    const storeIdsHash = `${storeIdList.length > 0 ? [...storeIdList].sort().join(',') : 'all'}|c:${companyIdList.length > 0 ? [...companyIdList].sort().join(',') : 'all'}`;
    const cacheFilter = { year: year || 'all', store_ids_hash: storeIdsHash };
    
    if (!forceRefresh) {
      const cachedStats = await base44.asServiceRole.entities.DriverOverviewStatsCache.filter(cacheFilter);
      
      if (cachedStats && cachedStats.length > 0) {
        const cache = cachedStats[0];
        const cacheAge = Date.now() - new Date(cache.calculated_at).getTime();
        
        // CRITICAL: Extended cache for historical years (24 hours), current year (1 hour)
        const currentYear = new Date().getFullYear();
        const isCurrentYear = !year || year === 'all' || parseInt(year) === currentYear;
        const maxCacheAge = isCurrentYear ? 3600000 : 86400000; // 1hr current, 24hr historical
        
        if (cacheAge < maxCacheAge) {
          // Cached stats written before Oct 26 2026 lack routesWorked (sidebar badge
          // source) — treat them as stale so the next response includes route totals.
          const cachedHasRoutes = Array.isArray(cache.driver_stats)
            && cache.driver_stats.length > 0
            && typeof cache.driver_stats[0].routesWorked === 'number';
          if (cachedHasRoutes) {
            console.log(`✅ [getDriverOverviewStats] Using cached stats (age: ${Math.round(cacheAge / 60000)}min)`);
            return Response.json({
              year: cache.year,
              driverStats: cache.driver_stats,
              totalDrivers: cache.driver_stats.length,
              totalDeliveries: cache.driver_stats.reduce((sum, d) => sum + d.totalStops, 0),
              totalRoutes: cache.driver_stats.reduce((sum, d) => sum + (d.routesWorked || 0), 0),
              fromCache: true
            });
          }
          console.log('♻️ [getDriverOverviewStats] Cached stats predate routesWorked — recomputing');
        }
      }
    } else {
      console.log('🔄 [getDriverOverviewStats] Force refresh requested, bypassing cache...');
    }

    console.log('🔄 [getDriverOverviewStats] Cache miss or expired, calculating fresh stats...');

    // Build filter for year
    let deliveryFilter = {};
    const currentYear = new Date().getFullYear();
    const normalizedYear = year || currentYear;
    if (normalizedYear && normalizedYear !== 'all') {
      const yearInt = parseInt(normalizedYear, 10);
      deliveryFilter.delivery_date = {
        $gte: `${yearInt}-01-01`,
        $lte: `${yearInt}-12-31`
      };
    }

    // CRITICAL: Fetch deliveries in chunks to avoid rate limiting
    // Fetch with sorting by date descending and limit to 1000 per request
    const deliveries = [];
    let pageCount = 0;
    let hasMore = true;
    
    while (hasMore && pageCount < 12) { // Max 12 pages = 12,000 deliveries
      const pageDeliveries = await base44.asServiceRole.entities.Delivery.filter(
        deliveryFilter, 
        '-delivery_date', 
        1000,
        pageCount * 1000
      );
      
      if (!pageDeliveries || pageDeliveries.length === 0) {
        hasMore = false;
      } else {
        deliveries.push(...pageDeliveries);
        pageCount++;
        // Add small delay between requests to avoid rate limiting
        await new Promise(resolve => setTimeout(resolve, 350));
      }
    }
    
    console.log(`📊 [getDriverOverviewStats] Fetched ${deliveries.length} deliveries in ${pageCount} requests`);

    // Fetch patients in chunks too
    const patients = [];
    pageCount = 0;
    hasMore = true;
    
    while (hasMore && pageCount < 6) {
      const pagePatients = await base44.asServiceRole.entities.Patient.filter({}, 'full_name', 1000, pageCount * 1000);
      
      if (!pagePatients || pagePatients.length === 0) {
        hasMore = false;
      } else {
        patients.push(...pagePatients);
        pageCount++;
        // Add small delay between requests
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    }
    
    const patientMap = new Map((patients || []).map(p => [p.id, p]));
    console.log(`👥 [getDriverOverviewStats] Fetched ${patients.length} patients in ${pageCount} requests`);

    // Helper function to check if delivery is a return
    const isReturn = (delivery) => {
      const patient = patientMap.get(delivery.patient_id);
      const notesReturn = (delivery.delivery_notes || '').toLowerCase().includes('return');
      const addressReturn = patient && (patient.address || '').toLowerCase().includes('rtn');
      return notesReturn || addressReturn;
    };

    // Get today's date string
    const todayStr = new Date().toISOString().split('T')[0];

    // Group deliveries by driver_id
    const driverStatsMap = new Map();
    // SIDEBAR ROUTES BADGE (owner spec Oct 26 2026): a "route" = one driver working one
    // date. Unique (driver_id, delivery_date) pairs per driver = routesWorked; the sum
    // across drivers = totalRoutes. The sidebar previously derived this from the full
    // local IDB (which now only holds the selected date slice), so it comes from these
    // cached year stats instead — no client-side full-IDB read.
    const driverDateSets = new Map();

    (deliveries || []).forEach(delivery => {
      if (!delivery || !delivery.driver_id) return;

      // Company/store scope: company_id is authoritative, store_id is the fallback
      // for rows with no stamp (dispatchers still pass their store list alone).
      if (!inScope(delivery)) {
        return;
      }

      const driverId = delivery.driver_id;
      
      if (!driverStatsMap.has(driverId)) {
        driverStatsMap.set(driverId, {
          driverId: driverId,
          // The name the stops themselves carry. A driver whose AppUser row is gone
          // still gets a card on the client, and this is what names it — and what
          // tells a genuine former driver apart from a stale duplicate id on
          // someone else's stop (owner report Dec 23 2026).
          driverName: delivery.driver_name || null,
          totalStops: 0,
          pickups: 0,
          completed: 0,
          failed: 0,
          returned: 0,
          todayStats: {
            active: 0,
            completed: 0,
            failed: 0,
            returned: 0,
            total: 0
          }
        });
      }

      const stats = driverStatsMap.get(driverId);
      if (!stats.driverName && delivery.driver_name) stats.driverName = delivery.driver_name;
      stats.totalStops++;

      // Routes badge: unique dates this driver worked (year-scoped deliveries only)
      if (delivery.delivery_date) {
        let dateSet = driverDateSets.get(driverId);
        if (!dateSet) { dateSet = new Set(); driverDateSets.set(driverId, dateSet); }
        dateSet.add(delivery.delivery_date);
      }

      // Count pickups (completed store pickups)
      const isPickup = !delivery.patient_id || delivery.patient_id === '';
      if (isPickup && delivery.status === 'completed') {
        stats.pickups++;
      }

      // Count completed deliveries (patient deliveries only)
      const isPatientDelivery = delivery.patient_id && delivery.patient_id !== '';
      if (isPatientDelivery && delivery.status === 'completed') {
        stats.completed++;
      }

      // Count returns
      if (isReturn(delivery)) {
        stats.returned++;
      }

      // Count failed
      if (delivery.status === 'failed') {
        stats.failed++;
      }

      // Today's stats
      if (delivery.delivery_date === todayStr) {
        stats.todayStats.total++;
        
        if (['in_transit', 'en_route', 'pending'].includes(delivery.status)) {
          stats.todayStats.active++;
        }
        if (delivery.status === 'completed' || delivery.status === 'delivered') {
          stats.todayStats.completed++;
        }
        if (delivery.status === 'failed' && !isReturn(delivery)) {
          stats.todayStats.failed++;
        }
//        if (delivery.status === 'returned' || isReturn(delivery)) {
//          stats.todayStats.returned++;
//        }
      }
    });

    // Convert map to array and add completion rate
    const driverStats = Array.from(driverStatsMap.values()).map(stats => ({
      ...stats,
      routesWorked: (driverDateSets.get(stats.driverId) || new Set()).size,
      completionRate: stats.totalStops > 0 ? Math.round((stats.completed / stats.totalStops) * 100) : 0
    }));
    const totalRoutes = driverStats.reduce((sum, ds) => sum + (ds.routesWorked || 0), 0);

    console.log(`📊 [getDriverOverviewStats] Returning stats for ${driverStats.length} drivers`);

    // CRITICAL: Save stats to cache for faster future access
    try {
      const cacheData = {
        year: year || 'all',
        store_ids_hash: storeIdsHash,
        driver_stats: driverStats,
        calculated_at: new Date().toISOString()
      };

      // Re-fetch cache to avoid race conditions
      const latestCache = await base44.asServiceRole.entities.DriverOverviewStatsCache.filter(cacheFilter);
      
      // Update existing cache or create new one
      if (latestCache && latestCache.length > 0) {
        const updatedCache = await base44.asServiceRole.entities.DriverOverviewStatsCache.update(latestCache[0].id, cacheData).catch((error) => {
          if (isNotFoundError(error)) return null;
          throw error;
        });
        if (updatedCache) {
          console.log('💾 [getDriverOverviewStats] Updated cache');
        } else {
          await base44.asServiceRole.entities.DriverOverviewStatsCache.create(cacheData);
          console.log('💾 [getDriverOverviewStats] Re-created cache after stale 404');
        }
      } else {
        await base44.asServiceRole.entities.DriverOverviewStatsCache.create(cacheData);
        console.log('💾 [getDriverOverviewStats] Created new cache entry');
      }
    } catch (cacheError) {
      console.warn('⚠️ [getDriverOverviewStats] Failed to save cache:', cacheError.message);
    }

    return Response.json({
      year: year || 'all',
      driverStats: driverStats,
      totalDrivers: driverStats.length,
      totalDeliveries: deliveries?.length || 0,
      totalRoutes,
      fromCache: false
    });

  } catch (error) {
    console.error('❌ [getDriverOverviewStats] Error:', error);
    return Response.json({ error: error.message }, { status: 500 });
  }
});