import React from 'react';
import OfflineSyncIndicator from '../layout/OfflineSyncIndicator';

// Rendered INSIDE the expanded stats card body (mobile + centered desktop).
// Uses renderInline=true so the dropdown expands as an accordion below the button,
// rather than floating with position:absolute which gets clipped by the card.
export default function DashboardOfflineSync({ currentUser, dailyPolylineCount, isExpanded }) {
  // OWNER REQUEST (Dec 3 2026): "for dispatchers make sure that when the stats
  // card is collapsed the Offline DB indicator is also hidden in the collapsed
  // area." It used to be gated on isMobile only, so on a tablet or desktop the
  // control stayed in the card even while the card was collapsed. The control now
  // belongs to the expanded body on every device: collapsed card, no indicator.
  if (!isExpanded) return null;

  return (
    <div className="w-full">
      <OfflineSyncIndicator renderInline={true} />
    </div>
  );
}
