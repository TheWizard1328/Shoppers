import React, { useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { X } from "lucide-react";
import DeliveryFormStaged from './DeliveryFormStaged';
import { useProjectionEngine, useProjectionEngineHold, useProjectionHoldGesture, PROJECTION_HOLD_LABEL, PROJECTION_HOLD_STYLE } from '@/components/utils/projectionEngine';
import { toast } from 'sonner';

export function buildDeliveryStagedPanelProps({
  sortedStagedDeliveries,
  pendingSourceDeliveries,
  sortedProjectedDeliveries,
  stores,
  patients,
  currentUser,
  editingStagedId,
  isMobileDevice,
  handleStagedDeliveryClick,
  handleClearForm,
  stagedDeliveries,
  fullPredictionListRef,
  setProjectedDeliveries,
  setStagedDeliveries,
  setEditingStagedId,
  patientSearchInputRef,
  confirmAddProjectedToStaged,
  setDeleteConfirmation,
  isLoadingPredictions,
  handleRefreshProjections,
  shouldAutoFocusFields,
  selectedDate
}) {
  return {
    sortedStagedDeliveries,
    pendingSourceDeliveries,
    sortedProjectedDeliveries,
    stores,
    patients,
    currentUser,
    editingStagedId,
    isMobileDevice,
    handleStagedDeliveryClick,
    handleClearForm,
    stagedDeliveries,
    fullPredictionListRef,
    setProjectedDeliveries,
    setStagedDeliveries,
    setEditingStagedId,
    patientSearchInputRef,
    confirmAddProjectedToStaged,
    setDeleteConfirmation,
    isLoadingPredictions,
    onRefreshProjections: handleRefreshProjections,
    shouldAutoFocusFields: shouldAutoFocusFields,
    selectedDate
  };
}

// Desktop staged panel
export function DeliveryStagedPanelDesktop({
  sortedStagedDeliveries,
  pendingSourceDeliveries,
  sortedProjectedDeliveries,
  stores,
  patients,
  currentUser,
  editingStagedId,
  isMobileDevice,
  handleStagedDeliveryClick,
  handleClearForm,
  stagedDeliveries,
  fullPredictionListRef,
  setProjectedDeliveries,
  setStagedDeliveries,
  setEditingStagedId,
  patientSearchInputRef,
  confirmAddProjectedToStaged,
  setDeleteConfirmation,
  isLoadingPredictions,
  onRefreshProjections,
  shouldAutoFocusFields,
  selectedDate
}) {
  // OWNER REQUEST (Dec 22 2026): press-and-hold on this button flips between the
  // in-app hard-coded projection manager (H) and the AI model (A). A plain tap
  // still just refreshes. Only the App Owner can switch, and the gate is in the
  // resolver, so a dispatcher holding it does nothing at all.
  const { badge, isOwner, cycle } = useProjectionEngine(currentUser);
  // A hold that cannot write must say so: console.warn is never forwarded to the
  // device log, so a silent null left the owner looking at an unchanged badge
  // (report Dec 22 2026). Errors still draw, per the toast rules.
  const holdCycle = useCallback(async () => {
    const next = await cycle();
    if (!next) { try { toast.error('Could not switch the projection engine'); } catch (_) {} }
    return next;
  }, [cycle]);
  const { firedRef, start: startHold, end: endHold } = useProjectionEngineHold({ isOwner, cycle: holdCycle });
  const holdGesture = useProjectionHoldGesture({ start: startHold, end: endHold });
  return (
    <div className="px-2 py-2 rounded-lg w-[300px] self-stretch flex-shrink-0 border-2 flex flex-col h-full min-h-0 overflow-hidden border-surface" style={{ background: 'var(--bg-slate-50)' }}>
      <Label className="text-sm font-semibold mb-2 text-body">
        Deliveries: (S: {sortedStagedDeliveries.filter((s) => !s.id).length} P: {sortedStagedDeliveries.filter((s) => s.id).length})
      </Label>
      <div className="flex-1 min-h-0 overflow-hidden">
        <DeliveryFormStaged
          sortedStagedDeliveries={sortedStagedDeliveries}
          pendingSourceDeliveries={pendingSourceDeliveries}
          sortedProjectedDeliveries={sortedProjectedDeliveries}
          stores={stores}
          patients={patients}
          currentUser={currentUser}
          editingStagedId={editingStagedId}
          isMobileDevice={isMobileDevice}
          handleStagedDeliveryClick={handleStagedDeliveryClick}
          handleClearForm={handleClearForm}
          stagedDeliveries={stagedDeliveries}
          fullPredictionListRef={fullPredictionListRef}
          setProjectedDeliveries={setProjectedDeliveries}
          setStagedDeliveries={setStagedDeliveries}
          setEditingStagedId={setEditingStagedId}
          patientSearchInputRef={patientSearchInputRef}
          confirmAddProjectedToStaged={confirmAddProjectedToStaged}
          setDeleteConfirmation={setDeleteConfirmation}
          isLoadingPredictions={isLoadingPredictions}
          shouldAutoFocusFields={shouldAutoFocusFields}
          selectedDate={selectedDate} />
        
      </div>
      <div className="pt-2 mt-2 border-t relative z-20 flex-shrink-0 pointer-events-auto border-surface">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-full text-xs relative z-20 pointer-events-auto text-body bg-surface select-none"
          {...holdGesture}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (firedRef.current) { firedRef.current = false; return; }
            console.log('[DeliveryStagedPanel] Refresh Projections clicked (desktop)');
            onRefreshProjections?.();
          }}
          title={isOwner ? `Tap to refresh. Hold ${PROJECTION_HOLD_LABEL} to switch to the ${badge.letter === 'A' ? 'hard-coded manager' : 'AI model'} (now: ${badge.label})` : undefined}
          style={{ ...PROJECTION_HOLD_STYLE, borderColor: 'var(--border-slate-300)' }}>
          
          <span className="flex items-center justify-center gap-1.5 w-full">
            {isLoadingPredictions ? 'Refreshing Projections...' : 'Refresh Projections'}
            {isOwner && (
              <span className={`text-[9px] leading-none px-1 py-0.5 rounded ${badge.className}`} aria-label={badge.label}>{badge.letter}</span>
            )}
          </span>
        </Button>
      </div>
    </div>);

}

// Mobile staged panel (slide-in overlay)
export function DeliveryStagedPanelMobile({
  show,
  onClose,
  sortedStagedDeliveries,
  // CRASH FIX (owner report Nov 16 2026: "every single time I try to open the
  // deliveries and pending stops tab on mobile from the Add To Route form it crashes").
  // The panel body already passed this prop down to DeliveryFormStaged, but the mobile
  // component never destructured it, so every mobile open threw a ReferenceError and
  // hit the error boundary. The desktop panel destructured it, which is why only
  // mobile crashed.
  pendingSourceDeliveries,
  sortedProjectedDeliveries,
  stores,
  patients,
  currentUser,
  editingStagedId,
  isMobileDevice,
  handleStagedDeliveryClick,
  handleClearForm,
  stagedDeliveries,
  fullPredictionListRef,
  setProjectedDeliveries,
  setStagedDeliveries,
  setEditingStagedId,
  patientSearchInputRef,
  confirmAddProjectedToStaged,
  setDeleteConfirmation,
  isLoadingPredictions,
  onRefreshProjections,
  shouldAutoFocusFields,
  selectedDate
}) {
  const { badge, isOwner, cycle } = useProjectionEngine(currentUser);
  // A hold that cannot write must say so: console.warn is never forwarded to the
  // device log, so a silent null left the owner looking at an unchanged badge
  // (report Dec 22 2026). Errors still draw, per the toast rules.
  const holdCycle = useCallback(async () => {
    const next = await cycle();
    if (!next) { try { toast.error('Could not switch the projection engine'); } catch (_) {} }
    return next;
  }, [cycle]);
  const { firedRef, start: startHold, end: endHold } = useProjectionEngineHold({ isOwner, cycle: holdCycle });
  const holdGesture = useProjectionHoldGesture({ start: startHold, end: endHold });
  return (
    <AnimatePresence>
      {show &&
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="absolute inset-0 bg-black/60 z-50"
        onClick={onClose}>
        
          <motion.div
          initial={{ x: '100%' }}
          animate={{ x: 0 }}
          exit={{ x: '100%' }}
          transition={{ type: 'spring', damping: 25, stiffness: 300 }}
          onClick={(e) => e.stopPropagation()}
          className="absolute right-0 top-0 bottom-0 w-[300px] shadow-2xl flex flex-col bg-surface">
          
            <div className="border-b p-4 flex items-center justify-between border-surface" style={{ background: 'var(--bg-slate-50)' }}>
              <h3 className="text-lg font-semibold text-body">
                Deliveries: (S: {sortedStagedDeliveries.filter((s) => !s.id).length} P: {sortedStagedDeliveries.filter((s) => s.id).length})
              </h3>
              <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close staged deliveries panel"><X className="w-4 h-4" /></Button>
            </div>
            <div className="flex-1 overflow-y-auto p-3" data-preserve-scroll="1">
              <DeliveryFormStaged
              sortedStagedDeliveries={sortedStagedDeliveries}
              pendingSourceDeliveries={pendingSourceDeliveries}
              sortedProjectedDeliveries={sortedProjectedDeliveries}
              stores={stores}
              patients={patients}
              currentUser={currentUser}
              editingStagedId={editingStagedId}
              isMobileDevice={isMobileDevice}
              handleStagedDeliveryClick={handleStagedDeliveryClick}
              handleClearForm={handleClearForm}
              stagedDeliveries={stagedDeliveries}
              fullPredictionListRef={fullPredictionListRef}
              setProjectedDeliveries={setProjectedDeliveries}
              setStagedDeliveries={setStagedDeliveries}
              setEditingStagedId={setEditingStagedId}
              patientSearchInputRef={patientSearchInputRef}
              confirmAddProjectedToStaged={confirmAddProjectedToStaged}
              setDeleteConfirmation={setDeleteConfirmation}
              isLoadingPredictions={isLoadingPredictions}
              shouldAutoFocusFields={shouldAutoFocusFields}
              selectedDate={selectedDate} />
            
            </div>
            <div className="mx-3 mb-2 pt-2 border-t relative z-20 flex-shrink-0 pointer-events-auto border-surface">
              <Button
              type="button"
              variant="outline"
              size="sm"
              className="w-full text-xs relative z-20 pointer-events-auto text-body bg-surface select-none"
              {...holdGesture}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (firedRef.current) { firedRef.current = false; return; }
                console.log('[DeliveryStagedPanel] Refresh Projections clicked (mobile)');
                onRefreshProjections?.();
              }}
              title={isOwner ? `Tap to refresh. Hold ${PROJECTION_HOLD_LABEL} to switch to the ${badge.letter === 'A' ? 'hard-coded manager' : 'AI model'} (now: ${badge.label})` : undefined}
              style={{ ...PROJECTION_HOLD_STYLE, borderColor: 'var(--border-slate-300)' }}>
              
                <span className="flex items-center justify-center gap-1.5 w-full">
                  {isLoadingPredictions ? 'Refreshing Projections...' : 'Refresh Projections'}
                  {isOwner && (
                    <span className={`text-[9px] leading-none px-1 py-0.5 rounded ${badge.className}`} aria-label={badge.label}>{badge.letter}</span>
                  )}
                </span>
              </Button>
            </div>
          </motion.div>
        </motion.div>
      }
    </AnimatePresence>);

}

// Delete confirmation dialog
export function DeliveryDeleteConfirmDialog({
  deleteConfirmation,
  setDeleteConfirmation,
  isDeletingPending,
  sortedStagedDeliveries,
  stores,
  stagedDeliveries,
  allDeliveries,
  onConfirmDelete
}) {
  if (!deleteConfirmation.show || !deleteConfirmation.staged) return null;

  const staged = deleteConfirmation.staged;
  const isPickup = !staged.patient_id;
  const otherPickups = isPickup ? sortedStagedDeliveries.filter((s) =>
  s.id && !s.patient_id && s.store_id === staged.store_id && s.id !== staged.id
  ) : [];
  const linkedStops = isPickup ? sortedStagedDeliveries.filter((s) =>
  s.id && s.patient_id && s.puid === staged.stop_id
  ) : [];

  if (isPickup && linkedStops.length > 0 && otherPickups.length > 0 && !deleteConfirmation.transferPickupId) {
    setTimeout(() => setDeleteConfirmation((prev) => ({ ...prev, transferPickupId: otherPickups[0].id })), 0);
  }

  return (
    <div className="fixed inset-0 z-[60000] bg-black/60 flex items-center justify-center p-4">
      <div className="rounded-lg shadow-xl max-w-md w-full p-4 border bg-surface" style={{ borderColor: 'var(--border-slate-300)' }}>
        <h3 className="text-lg font-semibold mb-2 text-body">
          Delete Pending {isPickup ? 'Pickup' : 'Delivery'}?
        </h3>
        <p className="text-sm mb-4 text-label">
          {isPickup ? <>Delete pickup for <strong className="text-body">{staged.store_name}</strong> [{staged.ampm_deliveries}]?</> : <>Delete delivery for <strong className="text-body">{staged.patient_name}</strong>? This action cannot be undone.</>}
        </p>

        {isPickup && linkedStops.length > 0 &&
        <>
            <p className="text-sm mb-2 text-orange-600 font-medium">⚠️ {linkedStops.length} pending stop{linkedStops.length > 1 ? 's' : ''} linked to this pickup</p>
            {otherPickups.length > 0 ?
          <div className="mb-4 space-y-2">
                <Label className="text-sm font-semibold">Transfer stops to:</Label>
                <Select
              value={deleteConfirmation.transferPickupId || otherPickups[0]?.id || "delete_all"}
              onValueChange={(value) => setDeleteConfirmation((prev) => ({ ...prev, transferPickupId: value === "delete_all" ? null : value }))}>
              
                  <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
                  <SelectContent className="z-[60010]">
                    <SelectItem value="delete_all">🗑️ Delete All Stops</SelectItem>
                    {otherPickups.map((pickup) =>
                <SelectItem key={pickup.id} value={pickup.id}>{pickup.store_name} [{pickup.ampm_deliveries}] (TR: {pickup.tracking_number})</SelectItem>
                )}
                  </SelectContent>
                </Select>
              </div> :

          <p className="text-sm mb-4 text-red-600 font-medium">⚠️ All Stops Will Be Deleted</p>
          }
          </>
        }

        <div className="flex gap-2 justify-end">
          <Button variant="outline" size="sm" onClick={() => setDeleteConfirmation({ show: false, staged: null, transferPickupId: null })} disabled={isDeletingPending}>Cancel</Button>
          <Button variant="destructive" size="sm" disabled={isDeletingPending} onClick={onConfirmDelete}>
            {isDeletingPending ? 'Processing...' : deleteConfirmation.transferPickupId ? 'Trans & Del' : 'Delete'}
          </Button>
        </div>
      </div>
    </div>);

}