import { base44 } from '@/api/base44Client';
import { haversineKm } from './geoUtils';
import { getAppOwnerUserIds } from './appOwnerResolver';
import { calculateDistanceKmSafe as calculateDistance } from './geoUtils';
import { 
  NOTIFICATION_EVENTS, 
  shouldNotify, 
  getNotificationMessage, 
  getRecipients,
  getNotificationLabel
} from './notificationRules';

/**
 * Send an in-app message for delivery events
 */
export async function sendDeliveryMessage({
  senderId,
  senderName,
  receiverId,
  receiverName,
  content
}) {
  if (!senderId || !receiverId || !content) {
    console.warn('[deliveryMessaging] Missing required fields:', { senderId, receiverId, content });
    return;
  }

  const conversationId = [senderId, receiverId].sort().join('_');

  let created = null;
  try {
    created = await base44.entities.Message.create({
      sender_id: senderId,
      sender_name: senderName || 'System',
      receiver_id: receiverId,
      receiver_name: receiverName || 'User',
      conversation_id: conversationId,
      content,
      read: false
    });
    console.log(`✉️ [deliveryMessaging] In-app message sent to ${receiverName}`);
  } catch (error) {
    console.error('[deliveryMessaging] Failed to send in-app message:', error);
  }
  return created;
}

/**
 * Fire-and-forget push notification alongside in-app messages
 */
export async function sendPushForNotification({ receiverId, senderName, content, event, titleOverride, actions, url, tag, requireInteraction, message_id, delivery_ids, reply_to, reply_to_name, channel }) {
  if (!receiverId || !content) return { sent: 0, reason: 'missing_receiver_or_content' };
  const title = titleOverride || (event && getNotificationLabel(event)) || senderName || 'RxDeliver';
  try {
    const payload = {
      user_id: receiverId,
      title,
      body: content,
      url: url || '/',
      force: true
    };
    // Pass through optional fields for action buttons and metadata
    if (actions) payload.actions = actions;
    if (tag) payload.tag = tag;
    if (requireInteraction) payload.requireInteraction = true;
    // Native Android channel (owner request Oct 26 2026): routes the push to an
    // event-specific notification channel so it can carry its own sound.
    if (channel) payload.channel = channel;
    // Embed action metadata into data so the SW click handler can use it
    if (message_id || delivery_ids || reply_to) {
      payload.data = {};
      if (message_id) payload.data.message_id = message_id;
      if (delivery_ids) payload.data.delivery_ids = delivery_ids;
      if (reply_to) payload.data.reply_to = reply_to;
      if (reply_to_name) payload.data.reply_to_name = reply_to_name;
    }
    // ONE RETRY. A transient 500 from the send function used to lose the push
    // outright: the owner saw the in-app message banner and no notification while
    // the client logged "Push notification failed: Request failed with status code
    // 500" (Dec 21 2026). The work is idempotent from the caller's side (same tag,
    // same payload), so a single retry after 800ms is safe and covers a cold-start
    // or rate-limited function.
    console.warn(`[PushClient] invoke ${event || 'event'} → user=${receiverId} title="${String(title || '').slice(0, 40)}" interactive=${Array.isArray(actions) && actions.length > 0} channel=${channel || '-'}`);
    // STALE-CONTAINER RETRY. Measured Dec 21 2026: the same function name answers
    // with two different builds depending on which container serves the call. A
    // direct call returns ver=w490 with four device rows and the iPhone accepted,
    // while the desktop's own stop push came back as ver=NONE, sent=3, no devices
    // and an apns error, i.e. a pre-APNs-fix build still resident on the
    // user-facing path. A response without the version stamp is therefore a stale
    // container, and re-invoking lands on a current one, so retry rather than
    // silently losing the iPhone.
    // ONE ATTEMPT, plus a single retry only when the call itself fails. Retrying a
    // stale reply re-sent the push to every device: the owner got three 'Stops
    // Assigned' notifications per stop on both APKs (Dec 21 2026). The stale sender
    // is avoided by calling pushSendV2, a function name with no old build behind it,
    // so a missing version stamp is now only reported, never retried.
    let res;
    try {
      res = await base44.functions.invoke('pushSendV2', payload);
    } catch (firstError) {
      console.warn(`[PushClient] invoke failed (${firstError?.message || firstError}) — retrying once`);
      await new Promise((r) => setTimeout(r, 800));
      res = await base44.functions.invoke('pushSendV2', payload);
    }
    // Unwrap axios .data if present
    const data = res?.data ?? res;
    console.warn(`[PushClient] ${event || 'event'} result → ver=${data?.ver || 'NONE'} sent=${data?.sent ?? '?'} apns=${(data?.devices || []).filter((x) => x?.kind === 'apns').length} devices=${(data?.devices || []).length} err=${data?.error || data?.message || '-'} raw=${JSON.stringify(data).slice(0, 600)}`);
    if (data?.sent > 0) {
      console.log(`🔔 [deliveryMessaging] Push sent to ${receiverId}: "${title}"`);
    } else {
      console.warn(`🔔 [deliveryMessaging] Push NOT delivered to ${receiverId}: ${data?.message || data?.error || JSON.stringify(data)}`);
    }
    return data;
  } catch (error) {
    console.warn('[deliveryMessaging] Push notification failed:', error?.message || error);
    return { sent: 0, error: error?.message || String(error) };
  }
}

/**
 * Send notification through configured channels (in-app + push)
 */
async function sendNotification({
  event,
  messageData,
  senderId,
  senderName,
  receiverId,
  receiverName
}) {
  const body = await getNotificationMessage(event, messageData);
  if (!body) return;

  // Send in-app message if enabled
  if (await shouldNotify(event, 'inApp')) {
    const label = getNotificationLabel(event);
    // Title on its own line, then the body
    const content = label ? `[${label}]\n${body}` : body;
    const msg = await sendDeliveryMessage({
      senderId,
      senderName,
      receiverId,
      receiverName,
      content
    });
    // Fire-and-forget push alongside each in-app message.
    // Pass message_id (for mark_read), sender info (for reply), and
    // actions from the configured NotificationTemplate so the push
    // carries the right quick-response buttons.
    const { getNotificationActions } = await import('./notificationRules');
    sendPushForNotification({
      receiverId,
      senderName,
      content: body,
      event,
      message_id: msg?.id,
      reply_to: senderId,
      reply_to_name: senderName,
      actions: getNotificationActions(event),
    });
  }
}

/**
 * Get dispatchers assigned to a store
 */
export function getDispatchersForStore(storeId, appUsers) {
  if (!storeId || !appUsers) return [];
  
  return appUsers.filter(user => {
    if (!user || !user.app_roles) return false;
    if (!user.app_roles.includes('dispatcher')) return false;
    if (user.status !== 'active') return false;
    const storeIds = user.store_ids || [];
    return storeIds.includes(storeId);
  });
}

/**
 * Get the App Owner(s) — resolved via the PLATFORM User entity
 * (User.role === 'admin'), NOT the AppUser 'admin' app_role.
 *
 * The old implementation returned every AppUser with the 'admin' app_role,
 * which sent "App Owner" notifications to all admins. The platform role is
 * the only authoritative App Owner signal (mirrors isAppOwner in userRoles).
 */
export async function getAppOwners(appUsers) {
  if (!appUsers) return [];
  const ownerIds = await getAppOwnerUserIds();
  if (!ownerIds || ownerIds.size === 0) {
    console.warn('[deliveryMessaging] getAppOwners — no platform owner ids resolved; sending to nobody instead of all admins');
    return [];
  }
  return appUsers.filter(user => {
    if (!user || !user.user_id) return false;
    if (user.status !== 'active') return false;
    return ownerIds.has(user.user_id);
  });
}

/**
 * Get all recipients based on recipient types array
 */
export async function getRecipientsForEvent(recipientTypes, { storeId, appUsers, driverId }) {
  const recipients = [];
  const seenIds = new Set();

  for (const type of recipientTypes) {
    let users = [];
    
    if (type === 'dispatchers') {
      users = getDispatchersForStore(storeId, appUsers);
      users = users.map(u => ({ id: u.user_id, name: u.user_name }));
    } else if (type === 'appowner') {
      // Platform App Owner only — see getAppOwners.
      const owners = await getAppOwners(appUsers);
      users = owners.map(u => ({ id: u.user_id, name: u.user_name }));
    } else if (type === 'admins') {
      // Explicit "all admins" recipient type (e.g. admin_broadcast) —
      // intentionally distinct from 'appowner'. Resolves to every ACTIVE
      // AppUser holding the 'admin' app_role.
      users = (appUsers || [])
        .filter(u => Array.isArray(u?.app_roles) && u.app_roles.includes('admin') && u?.status === 'active')
        .map(u => ({ id: u.user_id, name: u.user_name }));
    } else if (type === 'driver' && driverId) {
      const driver = appUsers?.find(u => u?.user_id === driverId);
      if (driver) {
        users = [{ id: driver.user_id, name: driver.user_name }];
      }
    }
    
    // Deduplicate
    for (const user of users) {
      if (user?.id && !seenIds.has(user.id)) {
        seenIds.add(user.id);
        recipients.push(user);
      }
    }
  }
  
  return recipients;
}

/**
 * Build special badges string for a delivery
 */
export function buildSpecialBadges(delivery, patient, { iconsOnly = false } = {}) {
  const badges = [];
  
  const hasCOD = delivery?.cod_total_amount_required > 0;
  const isFirstDelivery = delivery?.first_delivery || 
    patient?.notes?.toLowerCase().includes('first delivery') ||
    delivery?.delivery_instructions?.toLowerCase().includes('first delivery');
  const hasOversized = delivery?.oversized === true;
  const hasFridge = delivery?.fridge_item === true;
  const hasSignature = delivery?.signature_needed === true;

  // ORDER (owner spec Nov 10 2026): the 🆕 New badge always leads the set.
  if (isFirstDelivery) badges.push(iconsOnly ? '🆕' : '🆕 New');
  if (hasCOD) badges.push(iconsOnly ? '💵' : '💵 COD');
  if (hasOversized) badges.push(iconsOnly ? '📦' : '📦 Oversized');
  if (hasFridge) badges.push(iconsOnly ? '❄️' : '❄️ Fridge');
  if (hasSignature) badges.push(iconsOnly ? '✍️' : '✍️ Signature');

  // No spaces after the commas in the icon-only form (owner spec Nov 10 2026).
  return badges.length > 0 ? ` [${badges.join(iconsOnly ? ',' : ', ')}]` : '';
}

/**
 * Format time to 12-hour format
 */
function formatTime12Hour(timeString) {
  if (!timeString) return '';
  try {
    const timeParts = timeString.split(':');
    if (timeParts.length < 2) return timeString;
    const hours = parseInt(timeParts[0], 10);
    const minutes = parseInt(timeParts[1], 10);
    if (isNaN(hours) || isNaN(minutes)) return timeString;
    const period = hours >= 12 ? 'PM' : 'AM';
    const displayHours = hours % 12 || 12;
    return `${displayHours}:${String(minutes).padStart(2, '0')} ${period}`;
  } catch {
    return timeString;
  }
}

/**
 * Build ETA string for message
 */
export function buildETAString(delivery) {
  const eta = delivery?.delivery_time_eta || delivery?.delivery_time_start;
  if (!eta) return '';
  return ` (ETA: ${formatTime12Hour(eta)})`;
}

/**
 * Calculate distance between two coordinates in km
 */
// Consolidated into geoUtils (Sep 6 2026) — falsy coords -> null (previous semantics).

/**
 * Build the bulleted stop list used by the Stops Assigned messages.
 *
 * OWNER SPEC (Nov 10 2026): the badges and the distance are right-justified so
 * the distances line up down the list, and the "New" badge leads the badge set.
 * Columns are sized from the longest row, so every line stays aligned without
 * relying on a monospace font:
 *   • Roberta              [🆕,💵] [3.5 km]
 *   • Barbara Bishop       [💵] [3.0 km]
 */
export function buildAlignedDeliveryList(deliveries, patients, store) {
  const rows = (deliveries || []).map((delivery) => {
    const patient = patients?.find((p) => p?.id === delivery?.patient_id);
    return {
      name: patient?.full_name || delivery?.patient_name || 'Unknown',
      badges: buildSpecialBadges(delivery, patient, { iconsOnly: true }).trim(),
      distance: buildDistanceBadge(patient, store).trim(),
    };
  });
  if (!rows.length) return '';
  const nameW = Math.max(...rows.map((r) => r.name.length));
  const badgeW = Math.max(...rows.map((r) => r.badges.length));
  const distW = Math.max(...rows.map((r) => r.distance.length));
  const lines = rows.map((r) => {
    const left = `• ${r.name.padEnd(nameW)}`;
    const mid = badgeW ? ` ${r.badges.padEnd(badgeW)}` : '';
    const right = r.distance ? ` ${r.distance.padStart(distW)}` : '';
    return `${(left + mid + right).replace(/\s+$/, '')}`;
  });
  // Leading newline: the message templates append the list directly after the
  // "has assigned You N more deliverie(s)" line.
  return `\n${lines.join('\n')}`;
}

/**
 * Build distance badge from store
 */
export function buildDistanceBadge(patient, store) {
  if (!patient?.latitude || !patient?.longitude || !store?.latitude || !store?.longitude) {
    return '';
  }
  const distance = calculateDistance(
    store.latitude, store.longitude,
    patient.latitude, patient.longitude
  );
  if (distance === null) return '';
  return ` [${distance.toFixed(1)} km]`;
}

/**
 * Resolve the store's real dispatcher AppUser for messaging.
 *
 * Previously this returned a SYNTHETIC pseudo-user (`store_<id>` /
 * "<Store> (Store)") whenever no AppUser was literally named "<Store> (Store)"
 * — which is always, since real dispatcher accounts are just named after the
 * store (e.g. "Hamptons"). That fake identity never matches the real
 * dispatcher's user_id, so messages FROM the store (Stops Assigned) and TO
 * the store (Stops Accepted) landed in two separate conversation threads for
 * the same person — "Hamptons" and "Hamptons (Store)". Fix: always resolve
 * to the real active dispatcher AppUser assigned to this store and use its
 * plain user_name, no suffix — the same identity `relation:dispatchers`
 * resolves to in messageRuleEngine.js.
 */
export async function getStoreUser(store, appUsers = null) {
  if (!store || !store.id) {
    console.warn('[deliveryMessaging] Invalid store');
    return null;
  }

  const isActiveStoreDispatcher = (u) => {
    if (!u || u.status === 'inactive') return false;
    const roles = Array.isArray(u.app_roles) ? u.app_roles : (u.role ? [u.role] : []);
    const storeIds = Array.isArray(u.store_ids) ? u.store_ids : [];
    return roles.includes('dispatcher') && storeIds.some((id) => String(id) === String(store.id));
  };

  try {
    // 1. Check the roster already in memory (avoids an extra fetch on the
    //    common path where the caller already has it loaded).
    const cached = (appUsers || []).find(isActiveStoreDispatcher);
    if (cached) return { id: cached.user_id || cached.id, user_name: cached.user_name };

    // 2. Fresh roster lookup — the in-memory list can be a stale/filtered
    //    Dashboard snapshot missing the dispatcher.
    const fresh = await base44.entities.AppUser.filter({});
    const freshMatch = (fresh || []).find(isActiveStoreDispatcher);
    if (freshMatch) return { id: freshMatch.user_id || freshMatch.id, user_name: freshMatch.user_name };

    // 3. Store's explicit dispatcher assignment, validated against a real
    //    active dispatcher AppUser.
    if (store.dispatcher_id) {
      const byId = await base44.entities.AppUser.filter({ user_id: store.dispatcher_id });
      const validated = (byId || []).find((u) => u.status !== 'inactive' &&
        Array.isArray(u.app_roles) && u.app_roles.includes('dispatcher') && u.user_id === store.dispatcher_id);
      if (validated) return { id: validated.user_id, user_name: validated.user_name };
    }

    // 4. Last resort — no real dispatcher account exists for this store.
    // Keep the plain store name (no "(Store)" suffix) but this identity has
    // no real inbox, so the driver never gets an in-app reply thread merge.
    console.warn(`[deliveryMessaging] No real dispatcher AppUser found for store "${store.name}" — using synthetic sender`);
    return { id: `store_${store.id}`, user_name: store.name };
  } catch (error) {
    console.error('[deliveryMessaging] Error getting store user:', error);
    return null;
  }
}

// ============ NOTIFICATION FUNCTIONS ============
// These use the centralized rules from notificationRules.js

/**
 * 1. Driver accepts all pending deliveries
 * Message FROM driver TO configured recipients
 */
export async function notifyDriverAccepted({
  driver,
  store,
  appUsers,
  pendingCount = null,
  patientName = null
}) {
  if (!(await shouldNotify(NOTIFICATION_EVENTS.DRIVER_ACCEPTED, 'inApp'))) return;

  const recipientTypes = getRecipients(NOTIFICATION_EVENTS.DRIVER_ACCEPTED) || [];
  const recipients = await getRecipientsForEvent(recipientTypes, { 
    storeId: store?.id, 
    appUsers,
    driverId: driver?.id 
  });
  
  if (!recipients || recipients.length === 0) return;

  const driverName = driver?.user_name || driver?.full_name || 'Driver';
  const storeName = store?.name || store?.store_name || '';
  const messageData = { driverName, pendingCount, patientName, storeName };

  for (const recipient of recipients) {
    if (recipient.id === driver?.id) continue; // Don't notify self
    await sendNotification({
      event: NOTIFICATION_EVENTS.DRIVER_ACCEPTED,
      messageData,
      senderId: driver?.id,
      senderName: driverName,
      receiverId: recipient.id,
      receiverName: recipient.name
    });
  }
}



/**
 * 3. Dispatcher assigns all deliveries to driver
 * Message FROM store TO driver
 */
export async function notifyDispatcherAssignedAll({
  dispatcher,
  driver,
  store,
  deliveries,
  patients
}) {
  if (!(await shouldNotify(NOTIFICATION_EVENTS.DISPATCHER_ASSIGNED_ALL, 'inApp'))) return;

  const storeUser = await getStoreUser(store);
  if (!storeUser) return;

  const storeName = store?.name || 'Store';
  
  const deliveryList = buildAlignedDeliveryList(deliveries, patients, store);

  const messageData = { storeName, deliveryList, pendingCount: deliveries.length };

  // Message FROM store TO driver
  await sendNotification({
    event: NOTIFICATION_EVENTS.DISPATCHER_ASSIGNED_ALL,
    messageData,
    senderId: storeUser.id,
    senderName: storeUser.user_name,
    receiverId: driver?.id || driver?.user_id,
    receiverName: driver?.user_name || driver?.full_name
  });
}

/**
 * 4. Driver starts delivery (moves to next)
 * Message FROM driver TO configured recipients
 */
export async function notifyDriverStarted({
  driver,
  patientName,
  delivery,
  store,
  appUsers,
  pendingCount = null
}) {
  if (!(await shouldNotify(NOTIFICATION_EVENTS.DRIVER_STARTED, 'inApp'))) return;

  const recipientTypes = getRecipients(NOTIFICATION_EVENTS.DRIVER_STARTED) || [];
  const recipients = await getRecipientsForEvent(recipientTypes, { 
    storeId: store?.id, 
    appUsers,
    driverId: driver?.id 
  });
  
  if (!recipients || recipients.length === 0) return;

  const driverName = driver?.user_name || driver?.full_name || 'Driver';
  const messageData = { driverName, patientName, pendingCount };

  for (const recipient of recipients) {
    if (recipient.id === driver?.id) continue;
    await sendNotification({
      event: NOTIFICATION_EVENTS.DRIVER_STARTED,
      messageData,
      senderId: driver?.id,
      senderName: driverName,
      receiverId: recipient.id,
      receiverName: recipient.name
    });
  }
}

/**
 * 5. Driver completes delivery
 * Message FROM driver TO configured recipients
 */
export async function notifyDriverCompleted({
  driver,
  patientName,
  delivery,
  store,
  appUsers,
  pendingCount = null
}) {
  if (!(await shouldNotify(NOTIFICATION_EVENTS.DRIVER_COMPLETED, 'inApp'))) return;

  const recipientTypes = getRecipients(NOTIFICATION_EVENTS.DRIVER_COMPLETED) || [];
  const recipients = await getRecipientsForEvent(recipientTypes, { 
    storeId: store?.id, 
    appUsers,
    driverId: driver?.id 
  });
  
  if (!recipients || recipients.length === 0) return;

  const driverName = driver?.user_name || driver?.full_name || 'Driver';
  const messageData = { driverName, patientName, pendingCount };

  for (const recipient of recipients) {
    if (recipient.id === driver?.id) continue;
    await sendNotification({
      event: NOTIFICATION_EVENTS.DRIVER_COMPLETED,
      messageData,
      senderId: driver?.id,
      senderName: driverName,
      receiverId: recipient.id,
      receiverName: recipient.name
    });
  }
}

/**
 * 6. Driver marks delivery as failed
 * Message FROM driver TO configured recipients
 */
export async function notifyDriverFailed({
  driver,
  patientName,
  delivery,
  store,
  appUsers,
  failureReason = null
}) {
  if (!(await shouldNotify(NOTIFICATION_EVENTS.DRIVER_FAILED, 'inApp'))) return;

  const recipientTypes = getRecipients(NOTIFICATION_EVENTS.DRIVER_FAILED) || [];
  const recipients = await getRecipientsForEvent(recipientTypes, { 
    storeId: store?.id, 
    appUsers,
    driverId: driver?.id 
  });
  
  if (!recipients || recipients.length === 0) return;

  const driverName = driver?.user_name || driver?.full_name || 'Driver';
  const reasonText = failureReason ? `\nReason: ${failureReason}` : '';
  const trackingNum = delivery?.tracking_number ? ` [TR#${delivery.tracking_number}]` : '';
  
  // Build custom message with reason
  const customContent = `🚨 FAILED: ${driverName} marked ${patientName} as failed {trackingNum}${reasonText}`;

  for (const recipient of recipients) {
    if (recipient.id === driver?.id) continue;
    await sendDeliveryMessage({
      senderId: driver?.id,
      senderName: driverName,
      receiverId: recipient.id,
      receiverName: recipient.name,
      content: customContent
    });
  }
}

/**
 * 7. Driver retries delivery
 * Message FROM driver TO configured recipients
 */
export async function notifyDriverRetry({
  driver,
  patientName,
  delivery,
  store,
  appUsers,
  pendingCount = null
}) {
  if (!(await shouldNotify(NOTIFICATION_EVENTS.DRIVER_RETRY, 'inApp'))) return;

  const recipientTypes = getRecipients(NOTIFICATION_EVENTS.DRIVER_RETRY) || [];
  const recipients = await getRecipientsForEvent(recipientTypes, { 
    storeId: store?.id, 
    appUsers,
    driverId: driver?.id 
  });
  
  if (!recipients || recipients.length === 0) return;

  const driverName = driver?.user_name || driver?.full_name || 'Driver';
  const messageData = { driverName, patientName, pendingCount };

  for (const recipient of recipients) {
    if (recipient.id === driver?.id) continue;
    await sendNotification({
      event: NOTIFICATION_EVENTS.DRIVER_RETRY,
      messageData,
      senderId: driver?.id,
      senderName: driverName,
      receiverId: recipient.id,
      receiverName: recipient.name
    });
  }
}

/**
 * 8. Driver initiates return
 * Message FROM driver TO configured recipients
 */
export async function notifyDriverReturn({
  driver,
  patientName,
  delivery,
  store,
  appUsers,
  pendingCount = null
}) {
  if (!(await shouldNotify(NOTIFICATION_EVENTS.DRIVER_RETURN, 'inApp'))) return;

  const recipientTypes = getRecipients(NOTIFICATION_EVENTS.DRIVER_RETURN) || [];
  const recipients = await getRecipientsForEvent(recipientTypes, { 
    storeId: store?.id, 
    appUsers,
    driverId: driver?.id 
  });
  
  if (!recipients || recipients.length === 0) return;

  const driverName = driver?.user_name || driver?.full_name || 'Driver';
  const deliveryNotes = delivery?.delivery_notes || '';
  const messageData = { driverName, patientName, deliveryNotes, pendingCount };

  for (const recipient of recipients) {
    if (recipient.id === driver?.id) continue;
    await sendNotification({
      event: NOTIFICATION_EVENTS.DRIVER_RETURN,
      messageData,
      senderId: driver?.id,
      senderName: driverName,
      receiverId: recipient.id,
      receiverName: recipient.name
    });
  }
}

// ============ PAYROLL NOTIFICATION FUNCTIONS ============

/**
 * Get all admin users (app_roles includes 'admin')
 */
export function getAdminUsers(appUsers) {
  if (!appUsers) return [];
  return appUsers.filter(user => {
    if (!user || !user.app_roles) return false;
    if (!user.app_roles.includes('admin')) return false;
    if (user.status !== 'active') return false;
    return true;
  });
}

/**
 * 9. Driver confirms their payroll
 * Message FROM driver TO all admins (excluding optional excludeUserId)
 */
export async function notifyDriverConfirmedPayroll({
  driver,
  periodLabel,
  appUsers,
  excludeUserId = null
}) {
  const admins = getAdminUsers(appUsers);
  if (!admins || admins.length === 0) return;

  const driverName = driver?.user_name || driver?.full_name || 'Driver';
  const content = `💰 ${driverName} has confirmed his/her payroll for ${periodLabel}.`;

  for (const admin of admins) {
    if (admin.user_id === driver?.id) continue; // Don't notify self if driver is also admin
    if (excludeUserId && admin.user_id === excludeUserId) continue; // Exclude specified user
    await sendDeliveryMessage({
      senderId: driver?.id,
      senderName: driverName,
      receiverId: admin.user_id,
      receiverName: admin.user_name,
      content
    });
  }
}

/**
 * 10. Admin approves/finalizes payroll for all drivers
 * Message FROM admin TO each driver with deliveries
 */
export async function notifyAdminApprovedPayroll({
  admin,
  periodLabel,
  driversWithDeliveries,
  appUsers
}) {
  if (!driversWithDeliveries || driversWithDeliveries.length === 0) return;

  const adminName = admin?.user_name || admin?.full_name || 'Admin';

  for (const driverData of driversWithDeliveries) {
    const driverId = driverData.driver?.id || driverData.driver?.user_id;
    if (!driverId) continue;
    if (driverId === admin?.id) continue; // Don't message self

    // Find driver's AppUser for name
    const driverAppUser = appUsers?.find(au => au?.user_id === driverId || au?.id === driverId);
    const driverName = driverAppUser?.user_name || driverData.driver?.user_name || driverData.driver?.full_name || 'Driver';

    const content = `✅ ${driverName}, your payroll for ${periodLabel} has been confirmed and is in process.`;

    await sendDeliveryMessage({
      senderId: admin?.id,
      senderName: adminName,
      receiverId: driverId,
      receiverName: driverName,
      content
    });
  }
}