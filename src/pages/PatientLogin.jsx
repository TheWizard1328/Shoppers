import React, { useState, useEffect, useRef } from 'react';
import { Loader2, Phone, HeartPulse, CheckCircle, Mail } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { verifyPatient } from '@/functions/verifyPatient';
import { lookupPatientPhoneMatches } from '@/functions/lookupPatientPhoneMatches';
import { PatientSessionManager } from '@/components/patient-portal/PatientSessionManager';
import { patientNameIdentity } from '@/components/utils/patientLinkedRecords';
import PWAInstallPrompt from '@/components/common/PWAInstallPrompt';

const normalizePhone = (p) => (p || '').replace(/\D/g, '');
const VALID_PHONE_LENGTH = 10;

// OWNER REQUEST Dec 12 2026: no field may grab focus on a phone or tablet, so
// the on-screen keyboard stays down until the patient taps a field themselves.
// A coarse pointer covers Android/iOS phones and tablets, and the UA test is
// the belt for a device that reports a fine pointer (some Android WebViews).
const isTouchDevice = () => {
  if (typeof window === 'undefined') return false;
  try {
    if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return true;
  } catch { /* matchMedia unavailable — fall through to the UA test */ }
  return /Android|iPhone|iPad|iPod|Mobile/i.test(String(navigator?.userAgent || ''));
};

export default function PatientLogin() {
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [lookingUp, setLookingUp] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);

  // Phone lookup results
  const [phoneMatches, setPhoneMatches] = useState([]); // [{id, full_name, has_email, status, store_abbreviation, address}]
  // OWNER REQUEST Nov 4 2026: when every match is the SAME person (same name +
  // phone, different store/address) there is nothing to choose — one login
  // shows all of their records, so these are held only to explain that.
  const [householdMatches, setHouseholdMatches] = useState([]);
  // One row per PERSON, not per record (owner report Dec 12 2026): a number can
  // hold several records of the same patient, and the picker must never list
  // that patient twice.
  const [personGroups, setPersonGroups] = useState([]);
  const [selectedPatient, setSelectedPatient] = useState(null); // {id, full_name, has_email}
  const [showNamePicker, setShowNamePicker] = useState(false);



  const lookupTimerRef = useRef(null);
  const phoneInputRef = useRef(null);

  // If already logged in, redirect immediately
  useEffect(() => {
    if (PatientSessionManager.isValid()) {
      window.location.href = '/patient-portal';
    }
  }, []);

  // Desktop keeps the old convenience of a ready phone field. Touch devices get
  // nothing: the keyboard must not open before the patient asks for it.
  useEffect(() => {
    if (isTouchDevice()) return;
    if (PatientSessionManager.isValid()) return;
    phoneInputRef.current?.focus();
  }, []);

  // Debounced phone lookup — fires when phone reaches 10 digits
  useEffect(() => {
    clearTimeout(lookupTimerRef.current);
    const digits = normalizePhone(phone);

    if (digits.length < VALID_PHONE_LENGTH) {
      setPhoneMatches([]);
      setSelectedPatient(null);
      setShowNamePicker(false);
      setHouseholdMatches([]);
      setPersonGroups([]);
      setError('');
      return;
    }

    lookupTimerRef.current = setTimeout(async () => {
      setLookingUp(true);
      setError('');
      try {
        const res = await lookupPatientPhoneMatches({ phone: digits });
        const matches = res.data?.matches || [];
        // ONE ROW PER PERSON (owner rule Dec 12 2026): records that belong to
        // the same patient — same name once record annotations like "(Old)" are
        // ignored — are ONE entry, so the picker only appears when the number
        // really is shared by people with different names.
        const grouped = [];
        const byIdentity = new Map();
        for (const m of matches) {
          const key = patientNameIdentity(m.full_name) || String(m.id);
          if (!byIdentity.has(key)) {
            const group = { key, records: [] };
            byIdentity.set(key, group);
            grouped.push(group);
          }
          byIdentity.get(key).records.push(m);
        }
        const people = grouped.map((g) => ({
          key: g.key,
          records: g.records,
          primary: g.records.find((m) => String(m.status || 'active').toLowerCase() !== 'inactive') || g.records[0],
        }));
        setPersonGroups(people);

        if (people.length === 1) {
          // One person, several records: log them straight in on the active
          // record and let the portal merge every linked record.
          setPhoneMatches(matches);
          setHouseholdMatches(people[0].records);
          setSelectedPatient(people[0].primary);
          setShowNamePicker(false);
          return;
        }

        setHouseholdMatches([]);
        setPhoneMatches(matches);
        if (matches.length === 0) {
          setSelectedPatient(null);
          setShowNamePicker(false);
          setError('No patient found with that phone number.');
        } else {
          setSelectedPatient(null);
          setShowNamePicker(true);
        }
      } catch {
        setError('Could not look up phone number. Please try again.');
      } finally {
        setLookingUp(false);
      }
    }, 500);

    return () => clearTimeout(lookupTimerRef.current);
  }, [phone]);

  // Whether the email field should be enabled
  const phoneValid = normalizePhone(phone).length >= VALID_PHONE_LENGTH;
  const emailEnabled = phoneValid && !!selectedPatient;

  // Main login submit
  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!selectedPatient) return;
    setError('');
    setLoading(true);
    try {
      const payload = {
        patient_id: selectedPatient.id,
        phone: phone.trim(),
        email: email.trim() || undefined,
      };

      const res = await verifyPatient(payload);
      const data = res.data;

      if (data?.success && data?.patient) {
        PatientSessionManager.login({ ...data.patient, email: email.trim() || data.patient.email });
        setSuccess(true);
        setTimeout(() => { window.location.href = '/patient-portal'; }, 1200);
      } else {
        setError(data?.error || 'Verification failed. Please try again.');
      }
    } catch (err) {
      setError(err?.response?.data?.error || 'Verification failed. Please check your details.');
    } finally {
      setLoading(false);
    }
  };



  return (
    <div
      className="min-h-screen bg-gradient-to-br from-slate-50 to-slate-100 dark:from-slate-950 dark:to-slate-900 flex items-center justify-center p-4"
      style={{
        // --portal-vh (index.css, w306): full painted screen on an iPhone
        // home-screen app, plain 100dvh everywhere else.
        minHeight: 'var(--portal-vh, 100dvh)',
        paddingTop: 'calc(1rem + var(--app-inset-top))',
        paddingBottom: 'calc(1rem + var(--app-inset-bottom))',
      }}
    >
      <div className="w-full max-w-md">
        {/* Brand */}
        <div className="text-center mb-8">
          <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-slate-900 dark:bg-slate-100 mb-4 shadow-sm">
            <HeartPulse className="w-8 h-8 text-white dark:text-slate-900" />
          </div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">Patient Portal</h1>
          <p className="text-slate-500 dark:text-slate-400 mt-1 text-sm">Track your pharmacy deliveries</p>
        </div>

        <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-sm dark:shadow-lg dark:shadow-black/30 border border-slate-200 dark:border-slate-700 p-8">

          {/* ── Main login form ── */}
          <>
              <h2 className="text-lg font-semibold text-slate-800 dark:text-slate-200 mb-1">Sign in to your portal</h2>
              <p className="text-sm text-slate-500 dark:text-slate-400 mb-6">Enter your phone number to get started.</p>

              {success && (
                <div className="mb-4 p-3 rounded-lg bg-green-50 dark:bg-green-950 border border-green-200 dark:border-green-900 text-green-700 dark:text-green-300 text-sm flex items-center gap-2">
                  <CheckCircle className="w-4 h-4 shrink-0" />
                  Verified! Loading your portal...
                </div>
              )}
              {error && <div className="mb-4 p-3 rounded-lg bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 text-sm">{error}</div>}

              <form onSubmit={handleSubmit} className="space-y-4">

                {/* 1) Phone — always first */}
                <div className="space-y-2">
                  <Label htmlFor="phone">Phone Number</Label>
                  <div className="relative">
                    <Phone className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 dark:text-slate-400" />
                    <Input id="phone" type="tel" placeholder="e.g. 780-555-1234" value={phone}
                      onChange={(e) => setPhone(e.target.value)} className="pl-10 h-12" required
                      ref={phoneInputRef} />
                    {lookingUp && (
                      <Loader2 className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 dark:text-slate-400 animate-spin" />
                    )}
                  </div>
                </div>

                {/* 2) Name picker — only when multiple patients share the same number */}
                {showNamePicker && personGroups.length > 1 && (
                  <div className="space-y-2">
                    <Label htmlFor="namePicker">Select Your Name</Label>
                    {/* OWNER REQUEST Nov 4 2026: each duplicate record identifies
                        itself, in this order — name, store abbreviation badge,
                        active/inactive badge, then the address. A native <select>
                        cannot render badges, so these are real buttons. */}
                    <div className="space-y-2">
                      {personGroups.map((g) => {
                        const m = g.primary;
                        const isSelected = selectedPatient?.id === m.id;
                        const isInactive = String(m.status || '').toLowerCase() === 'inactive';
                        const storeLabel = m.store_abbreviation || m.store_name || '';
                        const addressLine = [m.unit_number ? `Unit ${m.unit_number}` : '', m.address || '']
                          .filter(Boolean).join(' · ');
                        return (
                          <button
                            key={g.key}
                            type="button"
                            onClick={() => setSelectedPatient(m)}
                            className={`w-full text-left rounded-lg border px-4 py-3 transition-colors ${
                              isSelected
                                ? 'border-blue-500 bg-blue-50 dark:bg-blue-950/40'
                                : 'border-input bg-background hover:bg-slate-50 dark:hover:bg-slate-800'
                            }`}
                          >
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-semibold text-sm text-body">{m.full_name}</span>
                              {storeLabel && (
                                <span className="px-2 py-0.5 rounded text-[11px] font-bold uppercase tracking-wide bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200">
                                  {storeLabel}
                                </span>
                              )}
                              <span className={`px-2 py-0.5 rounded text-[11px] font-bold uppercase tracking-wide ${
                                isInactive
                                  ? 'bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300'
                                  : 'bg-green-100 text-green-700 dark:bg-green-950 dark:text-green-300'
                              }`}>
                                {isInactive ? 'Inactive' : 'Active'}
                              </span>
                              {g.records.length > 1 && (
                                <span className="px-2 py-0.5 rounded text-[11px] font-bold uppercase tracking-wide bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-300">
                                  {g.records.length} records
                                </span>
                              )}
                              {isSelected && <CheckCircle className="w-4 h-4 text-blue-600 shrink-0 ml-auto" />}
                            </div>
                            {addressLine && (
                              <p className="mt-1 text-xs text-soft truncate">{addressLine}</p>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Same person, several records — explained instead of chosen */}
                {householdMatches.length > 1 && (
                  <div className="px-4 py-3 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm text-slate-700 dark:text-slate-300">
                    <div className="flex items-center gap-2">
                      <CheckCircle className="w-4 h-4 text-green-600 shrink-0" />
                      <span>
                        Signed in as <span className="font-semibold">{householdMatches[0].full_name}</span>
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-soft">
                      You have {householdMatches.length} records. All of their deliveries are shown together.
                    </p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {householdMatches.map((m) => (
                        <span key={m.id} className="px-2 py-0.5 rounded text-[11px] font-bold uppercase tracking-wide bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200">
                          {m.store_abbreviation || m.store_name || 'Store'}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {/* Single match — show selected name as read-only confirmation */}
                {phoneMatches.length === 1 && selectedPatient && (
                  <div className="px-4 py-3 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm text-slate-700 dark:text-slate-300 flex items-center gap-2">
                    <CheckCircle className="w-4 h-4 text-green-600 shrink-0" />
                    Found: <span className="font-semibold">{selectedPatient.full_name}</span>
                  </div>
                )}

                {/* 3) Email — replaces "Full Name"; disabled until phone valid + patient selected */}
                <div className="space-y-2">
                  <Label htmlFor="email" className={!emailEnabled ? 'text-slate-400 dark:text-slate-400' : ''}>
                    Email Address
                    {!emailEnabled && <span className="ml-1 text-xs font-normal">(enter phone first)</span>}
                    {emailEnabled && !selectedPatient?.has_email && <span className="ml-1 text-xs font-normal text-blue-600">(you'll set this on first login)</span>}
                  </Label>
                  <div className="relative">
                    <Mail className={`absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 ${emailEnabled ? 'text-slate-400 dark:text-slate-400' : 'text-slate-300'}`} />
                    <Input
                      id="email"
                      type="email"
                      placeholder={emailEnabled ? 'you@example.com' : 'Enter phone number first'}
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      className={`pl-10 h-12 ${!emailEnabled ? 'bg-slate-50 dark:bg-slate-800 text-slate-400 dark:text-slate-400 cursor-not-allowed' : ''}`}
                      disabled={!emailEnabled}
                      required={emailEnabled && selectedPatient?.has_email}
                    />
                  </div>
                </div>

                <Button
                  type="submit"
                  className="w-full h-12 font-medium bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:hover:bg-white dark:text-slate-900"
                  disabled={loading || success || !selectedPatient}
                >
                  {loading ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" />Verifying...</> : 'Access My Deliveries'}
                </Button>
              </form>
          </>

          <p className="mt-6 text-center text-xs text-slate-400 dark:text-slate-400">
            Having trouble? Contact your pharmacy for assistance.
          </p>
        </div>

        <p className="text-center text-xs text-slate-400 dark:text-slate-400 mt-6">
          Staff?{' '}
          <a href="/login" className="text-slate-600 dark:text-slate-300 hover:underline font-medium">Staff Login →</a>
        </p>
      </div>
      <PWAInstallPrompt storageKey="patient_pwa_install_dismissed" />
    </div>
  );
}