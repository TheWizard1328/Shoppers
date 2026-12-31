// ── Paged fetch for ONE date's deliveries ───────────────────────────────────
// OWNER REPORT (Dec 30 2026): "When I change the date to a past date, there are
// still times where some of the data for the selected date + Driver is missing.
// Sometimes all the markers appear then all disappear, but a click of the
// refresh spinner brings them back. Other dates only a few markers and cards
// appear and nothing I do will bring any of the missing data back and other
// times it just appears moments later."
//
// A single Delivery.filter() call returns ONE page. A busy date holds more rows
// than a page (every store in the city, every driver), so the tail was silently
// dropped. The date sync then treated the short list as the complete truth: it
// PURGED the missing ids out of IndexedDB, so the date stayed thin for ever and
// every later visit re-fetched the same short page. A failed page read was
// worse — `.catch(() => [])` made an error look like "the server has nothing",
// which purged the whole date and made every marker vanish until a manual
// refresh.
//
// This helper pages until the server stops sending a full page, and reports
// whether the read is COMPLETE. Callers must only delete rows (or trust an
// offline slice as the whole date) when `complete` is true.
export const DELIVERY_FETCH_PAGE_SIZE = 1000;
const MAX_PAGES = 25; // 25,000 rows for one date — far beyond any real day

/**
 * @param {(filters: object, limit: number, skip: number) => Promise<any[]>} fetchPage
 * @param {object} baseFilters
 * @param {{pageSize?: number, maxPages?: number}} [options]
 * @returns {Promise<{rows: any[], complete: boolean, failed: boolean, capped: boolean, error?: any}>}
 */
export async function fetchDeliveriesPaged(fetchPage, baseFilters = {}, options = {}) {
  const pageSize = Number(options.pageSize) > 0 ? Number(options.pageSize) : DELIVERY_FETCH_PAGE_SIZE;
  const maxPages = Number(options.maxPages) > 0 ? Number(options.maxPages) : MAX_PAGES;
  const rows = [];
  for (let page = 0; page < maxPages; page++) {
    let batch;
    try {
      batch = await fetchPage({ ...baseFilters }, pageSize, page * pageSize);
    } catch (error) {
      return { rows, complete: false, failed: true, capped: false, error };
    }
    if (!Array.isArray(batch)) return { rows, complete: false, failed: true, capped: false };
    rows.push(...batch);
    if (batch.length < pageSize) return { rows, complete: true, failed: false, capped: false };
  }
  // Every page came back full: the date may hold more than we asked for, so the
  // read is NOT proof that the rest is gone.
  return { rows, complete: false, failed: false, capped: true };
}
