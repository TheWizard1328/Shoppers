import React, { useMemo, useState, useEffect } from "react";
import { useDevice } from '@/components/utils/DeviceContext';

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Search, X, Camera, Plus, Copy, MapPin, Store, ArrowRightLeft } from "lucide-react";
import { formatPhoneNumber } from '../utils/phoneFormatter';
import { getStoreColor } from '../utils/colorGenerator';
import { shouldShowStoreBadges } from '../utils/userRoles';
import { determineDeliveryAMPM } from '../utils/ampmUtils';
import { getLastReturnedInfo } from '../utils/patientHistoryUtils';

const userHasRole = (user, role) => {
  if (!user || !role) return false;
  if (Array.isArray(user.app_roles)) return user.app_roles.includes(role);
  if (user.app_role === role) return true;
  return false;
};

export default function DeliveryPatientSearch({
  patientSearch,
  setPatientSearch,
  selectedPatient,
  filteredPatients,
  highlightedPatientIndex,
  setHighlightedPatientIndex,
  selectedPatientIds,
  setSelectedPatientIds,
  isMultiSelectMode,
  isSaving,
  isScanning,
  formData,
  stores,
  newPatientDefaultStoreId = null,
  currentUser,
  patientSearchInputRef,
  addPatientButtonRef,
  onPatientSelect,
  onOpenExistingPatient,
  onAddSelectedPatients,
  onStartCamera,
  onDuplicatePatient,
  onNewAddressPatient,
  onTransferPatient,
  otherStoresMode = false,
  canOfferOtherStores = false,
  onUnlockOtherStores,
  otherStoreMatches = [],
  onCreatePatient,
  setIsPatientFormOpen,
  handleSearchKeyDown,
  locked = false,
  mobileStandalone = false,
  onTabKey = null,
  scheduledDriverMap = {},
  allDeliveries = [],
}) {
  const showCameraButton = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const { isMobile } = useDevice();
  // OWNER SPEC (Nov 24 2026): once either no-match action is used, the panel that
  // holds the Other Stores and Add New Patient buttons closes and stays closed
  // until the query changes again.
  const [noMatchActionsUsed, setNoMatchActionsUsed] = useState(false);
  useEffect(() => {
    setNoMatchActionsUsed(false);
  }, [patientSearch, otherStoresMode]);

  const visiblePatients = React.useMemo(() => {
    // Inactive patients: keep them in the results — sortFilteredPatients
    // already ranks them to the bottom of the list (owner Oct 5 2026).
    return (filteredPatients || []).filter((patient) => !patient?._isDeletedLocally);
  }, [filteredPatients]);

  const handlePatientSearchKeyDown = (e) => {
    if (e.key === 'Tab' && onTabKey) {
      e.preventDefault();
      onTabKey();
      return;
    }

    if (!visiblePatients.length) {
      handleSearchKeyDown?.(e);
      return;
    }

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const direction = e.key === 'ArrowDown' ? 1 : -1;
      const nextIndex = highlightedPatientIndex < 0 ?
      0 :
      Math.max(0, Math.min(visiblePatients.length - 1, highlightedPatientIndex + direction));

      setHighlightedPatientIndex(nextIndex);
      requestAnimationFrame(() => {
        document.getElementById(`patient-item-${nextIndex}`)?.scrollIntoView({ block: 'nearest' });
      });
      return;
    }

    if (e.key === 'Enter' && highlightedPatientIndex >= 0) {
      e.preventDefault();
      e.stopPropagation();
      addPatientButtonRef?.current?.blur?.();
      const highlightedPatient = visiblePatients[highlightedPatientIndex];
      if (!highlightedPatient?._isAlreadyStaged) {
        // Other-store records transfer on Enter too (same rule as the card click).
        if (highlightedPatient?._isOtherStore) {
          onTransferPatient?.(highlightedPatient);
        } else {
          onPatientSelect(highlightedPatient, false);
        }
      } else if (highlightedPatient) {
        // OWNER REQUEST (Dec 7 2026): Enter on an already staged / pending patient
        // reopens that entry instead of being a dead key press.
        onOpenExistingPatient?.(highlightedPatient);
      }
      setPatientSearch('');
      setHighlightedPatientIndex(-1);
      requestAnimationFrame(() => {
        patientSearchInputRef?.current?.focus?.();
        addPatientButtonRef?.current?.blur?.();
      });
      return;
    }

    handleSearchKeyDown?.(e);
  };

  return (
    <div className={`${mobileStandalone ? 'relative block w-full flex-none basis-full' : 'relative flex-1'} h-[102px] flex flex-col justify-between p-3 rounded-lg border border-surface`} style={{ background: 'var(--bg-slate-50)' }}>
      <div className="flex items-center justify-between min-h-[28px] mb-1">
        <Label className="text-sm font-semibold text-body">Patient Search</Label>
        <div className="min-h-[28px] flex items-center justify-end">
          {selectedPatient &&
          <div className="p-1.5 px-2.5 bg-emerald-50 border border-emerald-200 dark:bg-emerald-900/25 dark:border-emerald-800 rounded text-xs flex items-center gap-1.5 max-w-[200px]">
            <span className="text-emerald-700 dark:text-emerald-300 font-medium truncate">✓ {selectedPatient.full_name}</span>
            {stores && selectedPatient.store_id && (() => {
            const patientStore = stores.find((s) => s && s.id === selectedPatient.store_id);
            const storeAbbr = patientStore?.abbreviation;
            const storeColor = patientStore ? getStoreColor(patientStore) : '#64748b';
            const ampm = determineDeliveryAMPM(selectedPatient);
            const showBadge = shouldShowStoreBadges(currentUser);
            return (
              <>
                  {storeAbbr && showBadge &&
                <Badge className="text-white text-[10px] px-1.5 py-0 h-4" style={{ backgroundColor: storeColor }}>{storeAbbr}</Badge>
                }
                  {ampm && <Badge className="bg-slate-200 text-slate-700 dark:text-slate-300 text-[10px] px-1.5 py-0 h-4">{ampm.toUpperCase()}</Badge>}
                </>);

          })()}
          </div>
          }
        </div>
      </div>

      <div className="relative flex gap-2 items-end flex-nowrap">
        <div className="relative flex-1 min-w-0">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 dark:text-slate-400 z-10" />
          <Input
            ref={patientSearchInputRef}
            autoFocus
            type="text"
            placeholder="Search by name, address, phone, Care Pro, or CP name..."
            value={locked ? '' : patientSearch}
            onChange={(e) => {setPatientSearch(e.target.value);setHighlightedPatientIndex(-1);}}
            onKeyDown={handlePatientSearchKeyDown}
            className="pl-10 h-9"
            disabled={isSaving || locked} />
          
          {patientSearch &&
          <button type="button" onClick={() => {setPatientSearch('');setHighlightedPatientIndex(-1);}} className="absolute right-2 top-1/2 -translate-y-1/2 z-10">
              <X className="w-4 h-4" />
            </button>
          }
        </div>
        {showCameraButton &&
        <>
            <input type="file" accept="image/*" capture="environment" className="hidden" />
            <Button type="button" size="sm" variant="outline" className="h-9 w-9 p-0 flex-shrink-0" onClick={onStartCamera} disabled={isSaving || isScanning} title="Scan prescription label">
              {isScanning ? <div className="animate-spin w-4 h-4 border-2 border-slate-400 border-t-transparent rounded-full" /> : <Camera className="w-4 h-4" />}
            </Button>
          </>
        }
      </div>

      {patientSearch && !formData.patient_id &&
      <div className={`absolute top-full left-0 mt-1 max-h-64 overflow-y-auto border rounded-lg shadow-lg z-[40] ${isMobile || mobileStandalone ? 'right-0 w-full' : '-right-[150px]'} bg-surface border-surface`}>
          {selectedPatientIds.size > 1 &&
        <div className="sticky top-0 bg-emerald-50 dark:bg-emerald-900/25 border-b border-emerald-200 dark:border-emerald-800 p-2 flex items-center justify-between z-10">
              <span className="text-sm font-medium text-emerald-700 dark:text-emerald-300">{selectedPatientIds.size} selected</span>
              <div className="flex gap-2">
                <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => setSelectedPatientIds(new Set())}>Clear</Button>
                <Button type="button" size="sm" className="h-7 text-xs bg-emerald-600 hover:bg-emerald-700" onClick={onAddSelectedPatients}>Add Selected</Button>
              </div>
            </div>
        }

          {visiblePatients.length === 0 ?
        <div className="p-4 text-center text-slate-500 dark:text-slate-400 text-sm">
              {otherStoresMode ? 'No matches in other stores' : 'No patients found'}
              {/* OWNER SPEC (Nov 24 2026): a dispatcher or driver whose own
                  stores have no match gets the "Other Stores" peek to the LEFT of
                  Add New Patient. It is never shown to admins (they already
                  search every store) and never once the peek is unlocked. */}
              {(canOfferOtherStores || onCreatePatient) && !noMatchActionsUsed &&
          <div className="mt-3 flex items-stretch gap-2">
            {canOfferOtherStores && !otherStoresMode &&
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="flex-1 gap-2"
              onClick={() => { setNoMatchActionsUsed(true); onUnlockOtherStores?.(); }}>
              <Store className="w-4 h-4" /> Other Stores
            </Button>
            }
              {onCreatePatient && (userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'driver')) &&
          <Button
            ref={addPatientButtonRef}
            type="button"
            variant="outline"
            size="sm"
            className="flex-1 gap-2"
            onClick={async () => {
              setNoMatchActionsUsed(true);
              setPatientSearch('');
              setHighlightedPatientIndex(-1);
              setIsPatientFormOpen(true);
              // OWNER SPEC (Dec 7 2026): the store selector opens on the store the
              // user is nearest to, so the driver never has to pick it by hand.
              onCreatePatient((newPatient) => {
                setIsPatientFormOpen(false);
                onPatientSelect(newPatient, false);
              }, newPatientDefaultStoreId ? { store_id: newPatientDefaultStoreId, status: 'active', _isNew: true } : null);
            }}>
            
                  <Plus className="w-4 h-4" /> Add New Patient
                </Button>
          }
          </div>
          }
            </div> :

        <div className="divide-y">
              {visiblePatients.map((patient, index) => {
            const patientStore = stores?.find((s) => s && s.id === patient.store_id);
            const storeAbbr = patientStore?.abbreviation || '';
            const isHighlighted = index === highlightedPatientIndex;
            const isSelected = selectedPatientIds.has(patient.id);
            const isAlreadyStaged = patient._isAlreadyStaged;
            const isInactive = patient.status === 'inactive';
            const isOtherStorePatient = !!(patient._isOtherStore || otherStoresMode);
            return (
              <div
                key={patient.id}
                id={`patient-item-${index}`}
                className={`pt-2 pr-2 pl-2 text-sm text-left w-full transition-colors flex items-start gap-1 border-l-4 ${isInactive ? 'opacity-60' : ''} ${
                  isAlreadyStaged
                    ? 'bg-amber-100/80 border-amber-500'
                    : isSelected
                    ? 'bg-emerald-100/80 border-emerald-500'
                    : isHighlighted
                    ? 'bg-teal-100/80 border-teal-500'
                    : 'bg-card border-transparent hover:bg-accent/60'
                }`}>

                
                    {(isMultiSelectMode || selectedPatientIds.size > 0) &&
                <Checkbox
                  checked={isSelected}
                  onCheckedChange={(checked) => {
                    setSelectedPatientIds((prev) => {
                      const newSet = new Set(prev);
                      if (checked) newSet.add(patient.id);else newSet.delete(patient.id);
                      return newSet;
                    });
                  }}
                  className="mt-0.5" />

                }
                    <button
                  type="button"
                  onClick={(e) => {
                    if (isAlreadyStaged) {
                      // OWNER REQUEST (Dec 7 2026): an already staged / pending
                      // patient used to be a dead click. Selecting it reopens that
                      // entry from the Deliveries list instead of starting a duplicate.
                      setPatientSearch('');setHighlightedPatientIndex(-1);
                      onOpenExistingPatient?.(patient);
                      return;
                    }
                    if (e.shiftKey || e.ctrlKey || e.metaKey) {
                      setSelectedPatientIds((prev) => {
                        const newSet = new Set(prev);
                        if (newSet.has(patient.id)) newSet.delete(patient.id);else newSet.add(patient.id);
                        return newSet;
                      });
                    } else if (isOtherStorePatient) {
                      // OWNER SPEC (Nov 24 2026): tapping the card itself starts the
                      // transfer for other-store records; the Transfer text is a label.
                      setPatientSearch('');
                      setHighlightedPatientIndex(-1);
                      onTransferPatient?.(patient);
                    } else {
                      onPatientSelect(patient, false);
                      setPatientSearch('');
                      setHighlightedPatientIndex(-1);
                    }
                  }}
                  className="flex-1 text-left cursor-pointer">
                  
                      <div className="font-medium truncate flex items-center gap-1.5">
                        {patient.full_name}
                        {isInactive && <Badge className="bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-300 text-[10px] px-1.5 py-0 h-4">INACTIVE</Badge>}
                        {/* OWNER SPEC (Dec 2 2026): flag a patient whose last
                            delivery came back RETURNED after a failure, so the
                            dispatcher knows this add is a retry. */}
                        {(() => {
                          const _ret = getLastReturnedInfo(patient);
                          if (!_ret) return null;
                          const _d = String(_ret.return_delivery_date || _ret.delivery_date || '').slice(5, 10);
                          const _label = _d ? `RETURNED ${_d.replace('-', '/')}` : 'RETURNED';
                          return (
                            <Badge
                              title={`Last delivery ${_ret.delivery_date || ''} was returned${_ret.return_delivery_date ? ` on ${_ret.return_delivery_date}${_ret.return_delivery_time ? ` at ${_ret.return_delivery_time}` : ''}` : ''} - adding this stop stamps it as a retry`}
                              className="bg-rose-600 text-white text-[10px] px-1.5 py-0 h-4">
                              {_label}
                            </Badge>
                          );
                        })()}
                        {patient.care_pros && patient.cp_name && <span className="text-xs text-slate-500 dark:text-slate-400 font-normal">({patient.cp_name})</span>}
                        {isAlreadyStaged && <Badge className="bg-amber-200/80 text-amber-900 dark:text-amber-950 text-[10px] px-1.5 py-0 h-4">{patient._alreadyPending ? 'PENDING' : 'STAGED'}</Badge>}
                        {storeAbbr && (shouldShowStoreBadges(currentUser) || isOtherStorePatient) && (() => {
                      const color = patientStore ? getStoreColor(patientStore) : '#64748b';
                      return <Badge className="text-white text-[10px] px-1.5 py-0 h-4" style={{ backgroundColor: color }}>{storeAbbr}</Badge>;
                    })()}
                      </div>
                      <div className="text-muted-foreground my-2 pt-1 text-xs truncate">{patient.address}</div>
                      {patient.phone &&
                  <div className="text-xs text-muted-foreground truncate">
                          {formatPhoneNumber(patient.phone)}{patient.unit_number && <> • #{patient.unit_number}</>}
                        </div>
                  }
                    </button>
                    <div className="flex flex-col gap-1 ml-1">
                      {/* Cross-store records get TRANSFER only — never Duplicate or
                          Change (owner spec Nov 24 2026). */}
                      {isOtherStorePatient ? (
                        <div className="flex items-center justify-end gap-1 rounded-md text-xs h-5 px-2 select-none" aria-hidden="true" title="Tap this card to transfer the patient to your store">
                          <span className="text-amber-700 dark:text-amber-300">Transfer</span>
                          <ArrowRightLeft className="w-3 h-3 text-amber-600 dark:text-amber-300" />
                        </div>
                      ) : (
                      <>
                      <Button type="button" variant="ghost" size="sm" className="justify-end rounded-md text-xs h-5 px-2 hover:bg-blue-100/70 dark:hover:bg-blue-900/30" onClick={(e) => {e.stopPropagation();onDuplicatePatient(patient);}} title="Duplicate Patient">
                        <span className="text-blue-700 dark:text-blue-300">Duplicate</span>
                        <Copy className="w-3 h-3 text-blue-600 dark:text-blue-300" />
                      </Button>
                      <Button type="button" variant="ghost" size="sm" className="justify-end rounded-md text-xs h-5 px-2 hover:bg-purple-100/70 dark:hover:bg-purple-900/30" onClick={(e) => {e.stopPropagation();onNewAddressPatient(patient);}} title="New Address">
                        <span className="text-purple-700 dark:text-purple-300">Change</span>
                        <MapPin className="w-3 h-3 text-purple-600 dark:text-purple-300" />
                      </Button>
                      </>
                      )}
                    </div>
                  </div>);

          })}
            </div>
        }
        </div>
      }
    </div>);

}