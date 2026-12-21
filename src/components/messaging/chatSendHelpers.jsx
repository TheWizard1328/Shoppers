import { base44 } from '@/api/base44Client';
import { resolveGroupMemberIds } from './groupHelpers';

/**
 * Upload an image File via the Core UploadFile integration.
 * @returns {Promise<string>} file_url
 * @throws on upload failure or empty url
 */
export const uploadImageFile = async (file) => {
  const uploadRes = await base44.integrations.Core.UploadFile({ file });
  const fileUrl = uploadRes?.file_url || '';
  if (!fileUrl) throw new Error('Upload failed');
  return fileUrl;
};

// CLIENT TRACE (owner report Dec 21 2026: "no push for the in app message I sent
// from Hamptons"). console.warn ships to RemoteLogEntry, so these two lines settle
// the one question the server trace cannot: did the client even fire the invoke,
// and what did the function answer. Without them a silent early return and a
// never-called push look identical from the outside.
const firePushToRecipient = async (recipientId, title, body, tag, url, messageId) => {
  console.warn(`[PushClient] invoke message → user=${recipientId} title="${String(title || '').slice(0, 40)}" interactive=true`);
  const payload = {
    user_id: recipientId,
    title,
    body,
    tag,
    url,
    actions: [{ action: 'mark_read', title: 'Mark as Read' }],
    data: { message_id: messageId },
    force: true,
  };
  // One attempt, one retry only on a failed call. Retrying to escape a stale sender
  // re-sent the notification to every device, so the duplicate guard lives in the
  // function name (pushSendV2 has no old build behind it), not in a retry loop.
  try {
    const res = await base44.functions.invoke('pushSendV2', payload);
    const d = res?.data ?? res;
    console.warn(`[PushClient] message result → ver=${d?.ver || 'NONE'} sent=${d?.sent ?? '?'} apns=${(d?.devices || []).filter((x) => x?.kind === 'apns').length} devices=${(d?.devices || []).length} err=${d?.error || d?.message || '-'} raw=${JSON.stringify(d).slice(0, 600)}`);
  } catch (error) {
    console.warn('Push notification failed:', error?.message || error);
    await new Promise((r) => setTimeout(r, 800));
    try {
      await base44.functions.invoke('pushSendV2', payload);
    } catch (retryError) {
      console.warn('Push notification retry failed:', retryError?.message || retryError);
    }
  }
};

/**
 * Create + send a chat message (text or image) for either a 1:1 or group thread,
 * and fire push notifications to all relevant recipients.
 *
 * @param {Object} params
 * @param {Object} params.currentUser
 * @param {string} params.conversationId
 * @param {string|null} params.otherUserId  — receiver for 1:1 (null/empty for groups)
 * @param {string} params.otherUserName
 * @param {Object|null} params.group         — ConversationGroup record (group mode)
 * @param {Array} params.users               — for group member resolution
 * @param {string} params.content           — text or caption (may be empty for image-only)
 * @param {string} params.attachmentUrl     — image url (empty for text)
 * @param {boolean} params.isImage
 * @returns {Promise<Object>} created Message record
 */
export const sendChatMessage = async ({
  currentUser,
  conversationId,
  otherUserId,
  otherUserName,
  group,
  users,
  content,
  attachmentUrl = '',
  isImage = false,
}) => {
  const senderName = currentUser.user_name || currentUser.full_name || 'RxDeliver';
  const isGroup = !!(group && group.id);

  let createdMessage;
  if (isGroup) {
    const memberIds = resolveGroupMemberIds(group, users);
    createdMessage = await base44.entities.Message.create({
      sender_id: currentUser.id,
      sender_name: senderName,
      receiver_id: '',
      receiver_name: '',
      conversation_id: group.id,
      content,
      read: false,
      message_type: isImage ? 'image' : 'text',
      attachment_url: attachmentUrl,
      is_group: true,
      group_id: group.id,
      group_name: group.name,
      group_member_ids: memberIds,
      read_by: [currentUser.id],
    });
    const pushBody = isImage ? (content || '📷 Photo') : content;
    Promise.allSettled(
      memberIds
        .filter((id) => id !== currentUser.id)
        .map((uid) =>
          firePushToRecipient(
            uid,
            group.name,
            `${senderName}: ${pushBody}`,
            `chat-${group.id}`,
            `/?openChat=${group.id}&openChatName=${encodeURIComponent(group.name)}&openChatType=group`,
            createdMessage?.id
          )
        )
    );
  } else {
    createdMessage = await base44.entities.Message.create({
      sender_id: currentUser.id,
      sender_name: senderName,
      receiver_id: otherUserId,
      receiver_name: otherUserName,
      conversation_id: conversationId,
      content,
      // Self-messages (notes-to-self) are born read — they'd otherwise be
      // unopenable unread ghosts that never clear the badge.
      read: otherUserId === currentUser.id,
      message_type: isImage ? 'image' : 'text',
      attachment_url: attachmentUrl,
      is_group: false,
    });
    const pushBody = isImage ? (content || '📷 Photo') : content;
    firePushToRecipient(
      otherUserId,
      senderName,
      pushBody,
      `chat-${conversationId}`,
      `/?openChat=${encodeURIComponent(currentUser.id)}&openChatName=${encodeURIComponent(senderName)}`,
      createdMessage?.id
    );
  }

  return createdMessage;
};