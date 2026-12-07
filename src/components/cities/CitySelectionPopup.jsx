import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { MapPin, AlertCircle, Loader2 } from 'lucide-react';
import { base44 } from "@/api/base44Client";
import { resolveDeliveryCompanyId } from '@/components/utils/deliveryIdentity';

export default function CitySelectionPopup({ cities: citiesProp, currentUser, onCitySelected }) {
  const [selectedCityId, setSelectedCityId] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState(null);
  const [cities, setCities] = useState(citiesProp || []);
  const [isLoadingCities, setIsLoadingCities] = useState(!cities.length);
  // REMEMBERED CITY (owner report Dec 5 2026 — Sharuk, move to tomorrow): a
  // crash screen forced a restart, and the driver then had to pick his city
  // again even though AppUser already held it. Keep the last choice on the
  // device so a restart (or a failed AppUser read) can never re-prompt.
  const [rememberedCity, setRememberedCity] = useState(() => {
    try { return localStorage.getItem('rxdeliver_city_id') || null; } catch (_) { return null; }
  });

  // Self-recover: if the boot reached the city-selection path but no cities
  // were loaded from the offline DB / priority fetch (timeout or empty result),
  // fetch them fresh here so the admin is not deadlocked on a blank screen
  // with city = "waiting-for-selection" and no way to proceed.
  useEffect(() => {
    if (citiesProp?.length) { setCities(citiesProp); setIsLoadingCities(false); return; }
    let cancelled = false;
    (async () => {
      try {
        const fresh = await base44.entities.City.list();
        if (cancelled) return;
        const sorted = (fresh || []).sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity));
        setCities(sorted);
      } catch (e) {
        setError('Failed to load cities. Please retry.');
      } finally {
        if (!cancelled) setIsLoadingCities(false);
      }
    })();
    return () => { cancelled = true; };
  }, [citiesProp]);

  // Re-apply the remembered city as soon as the city list is known. A stale id
  // (city deleted or renamed) is dropped so the picker still shows.
  useEffect(() => {
    if (!rememberedCity) return;
    if (!cities.length) return;
    if (cities.some((c) => c && c.id === rememberedCity)) {
      try { onCitySelected?.(rememberedCity); } catch (_) { /* ignore */ }
    } else {
      try { localStorage.removeItem('rxdeliver_city_id'); } catch (_) { /* ignore */ }
      setRememberedCity(null);
    }
  }, [cities, rememberedCity]);

  const handleSave = async () => {
    if (!selectedCityId) {
      setError('Please select a city to continue');
      return;
    }

    setIsSaving(true);
    setError(null);

    try {
      console.log('🏙️ [CitySelectionPopup] Saving city selection:', selectedCityId);

      // Find the user's AppUser record
      const appUsers = await base44.entities.AppUser.list();
      const userAppUser = appUsers.find(au => au.user_id === currentUser.id);

      if (userAppUser) {
        // Update existing AppUser record
        await base44.entities.AppUser.update(userAppUser.id, {
          city_id: selectedCityId
        });
        console.log('✅ [CitySelectionPopup] Updated existing AppUser record');
      } else {
        // Create new AppUser record (edge case)
        // COMPANY (owner report Dec 2 2026): an AppUser born here had no company_id,
        // which then cascaded into that driver's Payroll records (both were null for
        // Mathew). Stamp the company at creation.
        await base44.entities.AppUser.create({
          user_id: currentUser.id,
          user_name: currentUser.full_name,
          city_id: selectedCityId,
          app_roles: ['driver'], // Default role
          company_id: currentUser.company_id || resolveDeliveryCompanyId(currentUser),
          status: 'active'
        });
        console.log('✅ [CitySelectionPopup] Created new AppUser record');
      }

      try { localStorage.setItem('rxdeliver_city_id', selectedCityId); } catch (_) { /* ignore */ }

      // Call the callback to update global filters and close popup
      onCitySelected(selectedCityId);
    } catch (err) {
      console.error('❌ [CitySelectionPopup] Error saving city:', err);
      setError('Failed to save city selection. Please try again.');
      setIsSaving(false);
    }
  };

  // A remembered city means there is nothing to ask: skip the dialog entirely.
  if (rememberedCity) return null;

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 bg-black/50 flex items-center justify-center z-[68000] p-4"
        style={{ backdropFilter: 'blur(4px)' }}
      >
        <motion.div
          initial={{ scale: 0.9, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          exit={{ scale: 0.9, opacity: 0 }}
          className="w-full max-w-md"
        >
          <Card className="border-2 border-emerald-500 shadow-2xl bg-surface" style={{ borderColor: '#10b981' }}>
            <CardHeader className="text-center space-y-2 pb-4">
              <div className="mx-auto w-12 h-12 bg-emerald-100 dark:bg-emerald-900/40 rounded-full flex items-center justify-center mb-2">
                <MapPin className="w-6 h-6 text-emerald-600 dark:text-emerald-400" />
              </div>
              <CardTitle className="text-2xl text-body">Welcome to RxDeliver</CardTitle>
              <CardDescription className="text-base text-soft">
                Please select your city to continue
              </CardDescription>
            </CardHeader>

            <CardContent className="space-y-4">
              {error && (
                <div className="flex items-center gap-2 p-3 rounded-lg text-sm" style={{ background: 'var(--bg-red-50, #fef2f2)', border: '1px solid var(--border-red-200, #fecaca)', color: '#b91c1c' }}>
                  <AlertCircle className="w-4 h-4 flex-shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              <div className="space-y-2">
                <label className="text-sm font-medium text-body-2">
                  Select Your City *
                </label>
                <div className="grid grid-cols-1 gap-2 max-h-[300px] overflow-y-auto p-1">
                  {isLoadingCities && (
                    <div className="flex items-center justify-center py-8 gap-2 text-soft">
                      <Loader2 className="w-5 h-5 animate-spin" />
                      <span className="text-sm">Loading cities…</span>
                    </div>
                  )}
                  {!isLoadingCities && !cities.length && (
                    <div className="flex flex-col items-center justify-center py-8 gap-3 text-soft">
                      <span className="text-sm">No cities available.</span>
                      <Button variant="outline" size="sm" onClick={() => { setIsLoadingCities(true); setError(null); setCities([]); }}>Retry</Button>
                    </div>
                  )}
                  {cities.map((city) => (
                    <button
                      key={city.id}
                      onClick={() => {
                        setSelectedCityId(city.id);
                        setError(null);
                      }}
                      disabled={isSaving}
                      className={`p-4 rounded-lg border-2 text-left transition-all ${isSaving ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}
                      style={selectedCityId === city.id
                        ? { borderColor: '#10b981', background: 'var(--bg-emerald-50, rgba(16,185,129,0.1))', boxShadow: '0 2px 8px rgba(0,0,0,0.15)' }
                        : { borderColor: 'var(--border-slate-200)', background: 'var(--bg-white)' }
                      }
                    >
                      <div className="flex items-center justify-between">
                        <div>
                          <h3 className="font-semibold text-body">{city.name}</h3>
                          <p className="text-sm text-label">
                            {city.province_state}, {city.country}
                          </p>
                        </div>
                        {selectedCityId === city.id && (
                          <div className="w-6 h-6 bg-emerald-500 rounded-full flex items-center justify-center">
                            <svg className="w-4 h-4 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
                            </svg>
                          </div>
                        )}
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              <Button
                onClick={handleSave}
                disabled={!selectedCityId || isSaving}
                className="w-full bg-emerald-600 hover:bg-emerald-700 h-11"
              >
                {isSaving ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                    Saving...
                  </>
                ) : (
                  'Continue'
                )}
              </Button>

              <p className="text-xs text-center text-soft">
                This will be saved to your profile
              </p>
            </CardContent>
          </Card>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
}