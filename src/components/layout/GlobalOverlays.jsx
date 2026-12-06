import { useEffect, useState } from 'react';
import ConnectionRecoveryBanner from './ConnectionRecoveryBanner';
import MobileOverlayBackHandler from './MobileOverlayBackHandler';
import PWAInstallPrompt from '../common/PWAInstallPrompt';
import DomainMigrationNotice from '../common/DomainMigrationNotice';
import PushNotificationPrompt from '../common/PushNotificationPrompt';
import LocationPermissionModal from '../location/LocationPermissionModal';
import DriverAvailabilityPrompt from './DriverAvailabilityPrompt';
import AppIssueSupport from './AppIssueSupport';
import CitySelectionPopup from '../cities/CitySelectionPopup';
import DeviceRegistration from '../devices/DeviceRegistration';
import FamilyGate from '../family/FamilyGate';
import { familyGateReason, FAMILY_GATE_COMPLETED } from '../utils/familyScope';
// FIRST-RUN ORDER (owner Nov 30 2026): registration -> first-boot notices and
// grants -> AI assistant window. These report each step to the shared gate.
import { setGateDeviceRegistered, setGateCitySelectionOpen } from '@/components/utils/firstRunGate';
import MessagingPanel from '../messaging/MessagingPanel';
import InviteQRCodeModal from '../common/InviteQRCodeModal';
import ConflictManager from '../dashboard/ConflictManager';
import MessageNotificationBalloon from '../messaging/MessageNotificationBalloon';
import WebSocketDiagnosticsCard from './WebSocketDiagnosticsCard';
import { isAppOwner, userHasRole } from '../utils/userRoles';
import { useSquareLedgerCacheGuard } from '../utils/squareLedgerOfflineManager';
import { useDevice } from '../utils/DeviceContext';

/**
 * GlobalOverlays
 * All floating modals/panels/banners extracted from Layout.jsx.
 * None of these affect the main layout structure.
 */
// Publishes the two blocking first-run steps to firstRunGate. Rendered first so
// the gate knows the state before the guide's first attempt.
function FirstRunStepReporter({ deviceRegistered, citySelectionOpen }) {
  useEffect(() => {
    setGateDeviceRegistered(deviceRegistered === true);
  }, [deviceRegistered]);
  useEffect(() => {
    setGateCitySelectionOpen(citySelectionOpen === true);
  }, [citySelectionOpen]);
  return null;
}

export default function GlobalOverlays({
  // device / layout isTabletPortrait,
  sidebarOpen, showMessaging, showInviteQRModal,
  showCitySelectionPopup, isFormOverlayOpen,
  deviceRegistered, setDeviceRegistered,
  showInitRetryHint,
  // data
  currentUser, cities, users, stores,
  initialConversation,
  unreadMessageCount,
  // handlers
  onRequestCloseOverlay,
  handleCitySelected,
  setShowMessaging,
  setInitialConversation,
  setUnreadMessageCount,
  setShowInviteQRModal,
  setSidebarOpen,
  pendingBlinkConversationId,
  setPendingBlinkConversationId,
}) {
  const { isMobile, isTabletPortrait } = useDevice();

  // ONE PROMPT AT A TIME ON FIRST BOOT (owner report Dec 6 2026): on a cold boot
  // with no cached data several windows stack up, and on his phone the device list
  // was visible but unclickable while the tablet was fine. The device chooser is a
  // Radix dialog, and every Radix dialog locks the body with pointer-events:none;
  // when the location/permission/install prompts mount while the chooser is open,
  // their lock wins and the device list behind them stops accepting clicks (the
  // tablet was unaffected because it already held the location grant, so that modal
  // never opened). While the chooser is up nothing else may open, and any stray
  // lock is cleared when it appears.
  const [deviceDialogUp, setDeviceDialogUp] = useState(false);
  // FAMILY GATE (owner Dec 6 2026): the family name + PIN step comes before every
  // other first-boot surface, so nothing else may paint or take a tap while it is up.
  const [familyGate, setFamilyGate] = useState(() => familyGateReason());
  useEffect(() => {
    const onFamilyDone = () => setFamilyGate(null);
    window.addEventListener(FAMILY_GATE_COMPLETED, onFamilyDone);
    return () => window.removeEventListener(FAMILY_GATE_COMPLETED, onFamilyDone);
  }, []);
  useEffect(() => {
    const onOpened = () => {
      setDeviceDialogUp(true);
      try { document.body.style.pointerEvents = 'auto'; } catch (_) {}
    };
    const onDone = () => {
      setDeviceDialogUp(false);
      try { document.body.style.pointerEvents = ''; } catch (_) {}
    };
    window.addEventListener('deviceDialogOpened', onOpened);
    window.addEventListener('deviceRegistrationCompleted', onDone);
    return () => {
      window.removeEventListener('deviceDialogOpened', onOpened);
      window.removeEventListener('deviceRegistrationCompleted', onDone);
    };
  }, []);
  // Owner-only: Square finance-audit ledger IDB cache is purged for non-owner accounts
  useSquareLedgerCacheGuard(currentUser);
  return (
    <>
      {familyGate && (
        <FamilyGate
          reason={familyGate}
          currentUser={currentUser}
          onDone={() => setFamilyGate(null)} />
      )}
      <ConnectionRecoveryBanner currentUser={currentUser} />
      {/* Location permission gate (owner request Nov 20 2026): explains the grant
          and re-triggers the OS approval when it is missing or denied. */}
      {!familyGate && !deviceDialogUp && <LocationPermissionModal />}
      <MobileOverlayBackHandler isMobile={isMobile} isTabletPortrait={isTabletPortrait} isOverlayOpen={sidebarOpen || showMessaging || showInviteQRModal || showCitySelectionPopup || isFormOverlayOpen} onRequestCloseOverlay={() => {if (sidebarOpen) setSidebarOpen(false);if (showMessaging) {setShowMessaging(false);setInitialConversation(null);}if (showInviteQRModal) setShowInviteQRModal(false);if (isFormOverlayOpen) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));}} />

      {/* wizardworxx.com migration notice (owner Oct 25 2026) */}
      {!familyGate && <DomainMigrationNotice />}

      {/* PWA Install Prompt */}
      {!familyGate && !deviceDialogUp && <PWAInstallPrompt />}

      {/* Push Notification Permission Prompt */}
      {!familyGate && !deviceDialogUp && <PushNotificationPrompt userId={currentUser?.id} />}

      {/* Driver-side Yes/No prompt for an active availability request —
          the in-app fallback for pushes received while the app was killed */}
      {!familyGate && !deviceDialogUp && <DriverAvailabilityPrompt currentUser={currentUser} />}

      {/* Headless: restart-detection boot beacon + App Issues push deep link */}
      <AppIssueSupport currentUser={currentUser} />

      {!familyGate && showCitySelectionPopup && currentUser &&
      <CitySelectionPopup
        cities={cities || []}
        currentUser={currentUser}
        onCitySelected={handleCitySelected} />
      }

      {/* FIRST-RUN ORDER: publish this step so GuideAssistant waits. */}
      <FirstRunStepReporter deviceRegistered={deviceRegistered} citySelectionOpen={showCitySelectionPopup} />

      {/* Device Registration - Shows existing devices or option to create new - ALL USERS */}
      {!familyGate && !showCitySelectionPopup && !deviceRegistered && currentUser &&
      <DeviceRegistration
        currentUser={currentUser}
        onDeviceRegistered={(device) => {
          console.log('✅ Device registered:', device);
          setDeviceRegistered(true);
          // Cache the registration to prevent re-prompting on refresh
          localStorage.setItem(`rxdeliver_device_registered_${device.device_identifier}`, 'true');
        }} />
      }

      {showMessaging &&
      <MessagingPanel
        currentUser={currentUser}
        users={users}
        onClose={() => {
          setShowMessaging(false);
          setInitialConversation(null);
        }}
        initialConversation={initialConversation}
        onUnreadCountChange={setUnreadMessageCount}
        pendingBlinkConversationId={pendingBlinkConversationId}
        onClearBlink={setPendingBlinkConversationId}
      />
      }

      {showInviteQRModal &&
      <InviteQRCodeModal
        isOpen={showInviteQRModal}
        onClose={() => setShowInviteQRModal(false)}
        currentUser={currentUser}
        stores={stores} />
      }

                  {/* Global Conflict Manager */}
                  <ConflictManager />
                  
                  {/* Message Notification Balloon */}
                               {currentUser && !showMessaging &&
      <MessageNotificationBalloon
        currentUser={currentUser}
        suppressBalloon={userHasRole(currentUser, 'dispatcher')}
        onOpenConversation={(conversationId, otherUserId, otherUserName) => {
          setInitialConversation({ conversationId, otherUserId, otherUserName });
          setShowMessaging(true);
          setUnreadMessageCount(0);
        }} />
      }
                               {/* WebSocket Diagnostics Card - App Owners only, non-primary devices */}
                               {isAppOwner(currentUser) &&
      <WebSocketDiagnosticsCard />
      }
    </>
  );
}