// Lightweight page data reloader used by Layout
// Provides a safe, fast way to prep page-scoped data from offline DB

import { format } from 'date-fns';

export const pageDataReloader = {
  // Returns a minimal object; Layout keeps global state and pages filter locally
  async reloadPageData(pageName, filters = {}) {
    const result = { page: pageName, prepared: false };

    try {
      // Lazy import to avoid bundling cost and to work offline-first
      const mod = await import('./offlineDatabase');
      const { offlineDB } = mod;

      // Optionally derive a small page-facing snapshot (non-destructive)
      const selectedDate = typeof filters?.selectedDate === 'string' ? filters.selectedDate : format(new Date(), 'yyyy-MM-dd');

      // OWNER REPORT (Dec 22 2026): the tablet's APK and PWA "keep crashing all day"
      // — the WebView renderer is killed 58 times (native crash log) and both shells
      // restart within seconds of each other. This reloader was a pure memory cost:
      // it read the ENTIRE delivery store plus every patient, store and app user on
      // every page change (months of rows, decrypted) to answer "does this date have
      // data?" and to hand back a 50-row preview. Two app instances doing that at
      // once on a tablet is exactly the spike that gets a renderer killed.
      // It now reads only the selected date's deliveries (date index) and only the
      // patients store when the Patients page asks for it. Nothing else used the
      // store or app-user arrays, so they are no longer read at all.
      if (pageName === 'Dashboard' || pageName === 'Deliveries') {
        const dayRows = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDate).catch(() => []);
        if (pageName === 'Dashboard') {
          result.prepared = true;
          result.meta = { hasSelectedDateData: (dayRows || []).length > 0 };
        } else {
          result.prepared = true;
          result.preview = { deliveries: (dayRows || []).slice(0, 50) };
        }
      } else if (pageName === 'Patients') {
        const patients = await offlineDB.getAll(offlineDB.STORES.PATIENTS).catch(() => []);
        result.prepared = true;
        result.preview = { patients: (patients || []).slice(0, 50) };
      } else {
        result.prepared = true; // No-op for other pages
      }

      // Soft notify interested listeners without forcing refetch
      try {
        window.dispatchEvent(new CustomEvent('pageDataPrepared', { detail: { page: pageName, date: selectedDate } }));
      } catch {}

      return result;
    } catch (err) {
      // Keep failure non-fatal; return a consistent shape
      return { page: pageName, prepared: false, error: err?.message || 'reloadPageData failed' };
    }
  }
};

export default pageDataReloader;