import { useEffect, useState } from 'react';
import { base44 } from '@/api/base44Client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  FAMILY_GATE_OPENED, FAMILY_GATE_COMPLETED,
  PIN_PATTERN, createFamily, getFamilyId, getFamilyName, joinFamily,
  listFamilies, markFamilyVerified, setFamilyContext, validateFamilyInput, verifyFamilyPin,
} from '@/components/utils/familyScope';

/**
 * FamilyGate — the very first thing a device must handle.
 *
 * OWNER REQUEST (Dec 6 2026): a family is created with a name and a 4–8 digit PIN,
 * and that only happens when (1) this device has never opened the app, or (2) the app
 * has not been opened on this device for more than a week. Everything else on screen
 * waits behind this gate, so it sits above the device chooser.
 *
 * NOTE ON SECURITY: the PIN locks the device, not the database. Family scoping in
 * familyScope.jsx is what stops one family asking for another's rows; the PIN stops
 * someone picking up an unlocked device. Platform-level access rules on each entity
 * are the only true server-side boundary.
 */
export default function FamilyGate({ reason, currentUser, onDone }) {
  const [mode, setMode] = useState(reason === 'week-idle' ? 'unlock' : 'create');
  const [familyName, setFamilyName] = useState(getFamilyName());
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!reason) return;
    try { window.dispatchEvent(new CustomEvent(FAMILY_GATE_OPENED)); } catch { /* ignore */ }
  }, [reason]);

  if (!reason) return null;

  const finish = () => {
    markFamilyVerified();
    try { window.dispatchEvent(new CustomEvent(FAMILY_GATE_COMPLETED)); } catch { /* ignore */ }
    if (onDone) onDone();
  };

  const handleCreate = async () => {
    setError('');
    const invalid = validateFamilyInput(familyName, pin, confirmPin);
    if (invalid) { setError(invalid); return; }
    setBusy(true);
    try {
      await createFamily(familyName, pin, currentUser);
      finish();
    } catch (err) {
      setError(err?.message || 'Could not create the family.');
    } finally {
      setBusy(false);
    }
  };

  const handleJoin = async () => {
    setError('');
    setBusy(true);
    try {
      await joinFamily(familyName, pin);
      finish();
    } catch (err) {
      setError(err?.message || 'Could not join that family.');
    } finally {
      setBusy(false);
    }
  };

  const handleUnlock = async () => {
    setError('');
    if (!PIN_PATTERN.test(String(pin))) { setError('The PIN must be 4 to 8 digits.'); return; }
    setBusy(true);
    try {
      const familyId = getFamilyId();
      const families = await listFamilies();
      const family = families.find((f) => f.id === familyId);
      if (!family) {
        // The family was deleted or this device was wiped: fall back to join/create.
        setMode('join');
        setError('That family is no longer available. Join it again with its name and PIN.');
        setBusy(false);
        return;
      }
      const ok = await verifyFamilyPin(family, pin);
      if (!ok) { setError('That PIN does not match this family.'); setBusy(false); return; }
      setFamilyContext(family);
      base44.entities.Family.update(family.id, { last_activity_at: new Date().toISOString() }).catch(() => {});
      finish();
    } catch (err) {
      setError(err?.message || 'Could not unlock the family.');
    } finally {
      setBusy(false);
    }
  };

  const title = mode === 'unlock'
    ? `Welcome back to ${getFamilyName() || 'your family'}`
    : mode === 'join' ? 'Join your family' : 'Create your family';

  const blurb = mode === 'unlock'
    ? 'The app has not been opened on this device for over a week, so confirm the family PIN to continue.'
    : mode === 'join'
      ? 'This device is new here. Enter the family name and PIN that were set up already.'
      : 'Set the family name and a 4 to 8 digit PIN. Every record in the app is linked to this family.';

  return (
    <div className="fixed inset-0 z-[69000] flex items-center justify-center bg-slate-900/80 p-4">
      <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-slate-900 shadow-2xl p-5">
        <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">{title}</h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">{blurb}</p>

        <div className="mt-4 space-y-3">
          {mode !== 'unlock' && (
            <div className="space-y-1">
              <Label className="text-xs text-slate-600 dark:text-slate-300">Family name</Label>
              <Input
                value={familyName}
                onChange={(e) => setFamilyName(e.target.value)}
                placeholder="e.g. Tauber"
                autoComplete="off"
                disabled={busy}
              />
            </div>
          )}

          <div className="space-y-1">
            <Label className="text-xs text-slate-600 dark:text-slate-300">Family PIN (4 to 8 digits)</Label>
            <Input
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
              inputMode="numeric"
              type="password"
              placeholder="••••"
              autoComplete="off"
              disabled={busy}
            />
          </div>

          {mode === 'create' && (
            <div className="space-y-1">
              <Label className="text-xs text-slate-600 dark:text-slate-300">Confirm PIN</Label>
              <Input
                value={confirmPin}
                onChange={(e) => setConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                inputMode="numeric"
                type="password"
                placeholder="••••"
                autoComplete="off"
                disabled={busy}
              />
            </div>
          )}

          {error && (
            <p className="text-xs text-red-600 dark:text-red-400">{error}</p>
          )}

          <Button
            className="w-full"
            disabled={busy}
            onClick={mode === 'unlock' ? handleUnlock : mode === 'join' ? handleJoin : handleCreate}>
            {busy ? 'Working…' : mode === 'unlock' ? 'Unlock' : mode === 'join' ? 'Join family' : 'Create family'}
          </Button>

          {mode === 'create' && (
            <button
              type="button"
              className="w-full text-xs text-blue-600 dark:text-blue-400 underline"
              onClick={() => { setMode('join'); setError(''); }}>
              My family already exists, let me join it
            </button>
          )}
          {mode === 'join' && (
            <button
              type="button"
              className="w-full text-xs text-blue-600 dark:text-blue-400 underline"
              onClick={() => { setMode('create'); setError(''); }}>
              Create a new family instead
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
