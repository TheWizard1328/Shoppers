import React, { useState, useEffect, useRef, useCallback, memo } from 'react';
import { base44 } from '@/api/base44Client';
import { loadConversationMessages, cacheMessages, notifyMessagesChanged } from './messageCache';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Send, ArrowLeft, Trash2, ImagePlus, X, Info, Loader2 } from 'lucide-react';
import { format } from 'date-fns';
import { parseEntityTimestamp } from '@/components/utils/localTimeHelper';
import MessageImageBubble from './MessageImageBubble';
import GroupMembersSheet from './GroupMembersSheet';
import { resolveGroupMemberIds } from './groupHelpers';
import { uploadImageFile, sendChatMessage } from './chatSendHelpers';
import {
  SYSTEM_UPDATES_SENDER_ID,
  isHiddenSystemBroadcastMessageForThisDevice } from
'./updateBroadcastConfig';

// OWNER REPORT (Nov 18 2026): incoming messages were landing out of order or not
// showing at all. Two causes: a realtime row was appended blindly (so a message with
// an older timestamp sat below newer ones, and a duplicate id could appear twice),
// and a row arriving without conversation_id was dropped by the guard above. Every
// update now goes through one merge that dedupes by id and re-sorts oldest→newest,
// which keeps the newest message at the bottom where it belongs.
// OWNER REPORT (Dec 11 2026): "messages are in the right order as soon as I load
// the thread but as soon as I send a message my message becomes the first message
// for that date not the most recent message at the bottom."
//
// ROOT CAUSE: the platform hands back TWO different shapes of the same field. Rows
// read from the entity list carry a bare UTC stamp with microseconds and NO zone
// marker ('2026-12-11T18:20:45.829000', verified on his own thread), while the row
// returned by the create call is zone-marked. Date.parse reads a bare date-time as
// LOCAL time, so in Edmonton every loaded row measured 7 hours NEWER than it really
// was, while the message he had just sent measured correctly. On load the shift is
// uniform, so the order looked perfect; the moment a fresh row joined the list it
// sorted ~7 hours into the past, i.e. above every message already loaded for today
// and directly under yesterday's last message - "the first message for that date".
//
// So every message timestamp in this thread goes through parseEntityTimestamp,
// which appends Z when the stamp carries no zone (see localTimeHelper). Both shapes
// now mean the same instant and the newest message stays at the bottom.
const messageTimeMs = (m) => {
  const parsed = parseEntityTimestamp(m?.created_date);
  const t = parsed ? parsed.getTime() : NaN;
  if (Number.isFinite(t)) return t;
  return Number(m?.__optimistic ? Number.MAX_SAFE_INTEGER : 0);
};

export function mergeMessages(prev, incoming) {
  const byId = new Map();
  for (const m of (Array.isArray(prev) ? prev : [])) {
    if (m?.id) byId.set(String(m.id), m);
  }
  for (const m of (Array.isArray(incoming) ? incoming : [])) {
    if (!m) continue;
    const key = String(m.id || `${m.sender_id}-${m.created_date}-${m.content || ''}`);
    byId.set(key, { ...(byId.get(key) || {}), ...m });
  }
  return Array.from(byId.values()).sort((a, b) => {
    const d = messageTimeMs(a) - messageTimeMs(b);
    if (d !== 0) return d;
    return String(a?.id || '').localeCompare(String(b?.id || ''));
  });
}

function ChatWindow({
  currentUser,
  conversationId,
  otherUserId,
  otherUserName,
  group,
  users,
  onBack,
  onMessagesRead,
  autoFocus,
  // DELETE RIGHTS (owner request Nov 4 2026): only the AppOwner may delete a
  // message or a whole thread. The parent passes this in from isAppOwner().
  canDelete = false,
  onThreadDeleted,
  // Full-bleed mobile panel passes the bottom-nav / home-indicator pad here so the
  // composer row (not the whole card) clears the chrome.
  composerSafeBottom
}) {
  const [messages, setMessages] = useState([]);
  const [newMessage, setNewMessage] = useState('');
  const [pendingImage, setPendingImage] = useState(null); // { file, previewUrl }
  const [isSending, setIsSending] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [resolvedGroup, setResolvedGroup] = useState(group || null);
  const [showMembersSheet, setShowMembersSheet] = useState(false);
  const messagesEndRef = useRef(null);
  // OWNER SPEC (Nov 19 2026): opening a thread lands on the FIRST UNREAD
  // message; when everything is already read it lands on the last message.
  // After that first landing, new messages keep pulling the view to the bottom.
  const messageListRef = useRef(null);
  const initialScrollDoneRef = useRef(false);
  const inputRef = useRef(null);
  const fileInputRef = useRef(null);
  const focusRestoreTimeoutRef = useRef(null);
  const shouldRestoreFocusRef = useRef(false);
  const intentionalBlurRef = useRef(false);
  const lastFocusAtRef = useRef(0);
  const isMobileRef = useRef(false);
  const isSystemUpdatesConversation = otherUserId === SYSTEM_UPDATES_SENDER_ID;
  const isGroupMode = !!(resolvedGroup && resolvedGroup.id);

  // Resolve the group record when opened via deep-link without a group prop.
  useEffect(() => {
    if (group) {setResolvedGroup(group);return;}
    if (otherUserId || !conversationId || isSystemUpdatesConversation) {setResolvedGroup(null);return;}
    let cancelled = false;
    (async () => {
      try {
        const g = await base44.entities.ConversationGroup.get(conversationId);
        if (!cancelled && g?.id) setResolvedGroup(g);
      } catch (_e) {

        // not a group — leave as direct
      }})();
    return () => {cancelled = true;};
  }, [group, otherUserId, conversationId, isSystemUpdatesConversation]);

  const scrollToBottom = useCallback(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, []);

  const restoreInputFocus = useCallback((delay = 0) => {
    if (focusRestoreTimeoutRef.current) window.clearTimeout(focusRestoreTimeoutRef.current);
    focusRestoreTimeoutRef.current = window.setTimeout(() => {
      if (!shouldRestoreFocusRef.current || intentionalBlurRef.current || isSystemUpdatesConversation) return;
      const inputElement = inputRef.current;
      if (!inputElement || document.activeElement === inputElement) return;
      inputElement.focus({ preventScroll: true });
      const cursorPosition = inputElement.value?.length || 0;
      try {inputElement.setSelectionRange(cursorPosition, cursorPosition);} catch (_e) {}
    }, delay);
  }, [isSystemUpdatesConversation]);

  useEffect(() => {
    isMobileRef.current = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
    return () => {if (focusRestoreTimeoutRef.current) window.clearTimeout(focusRestoreTimeoutRef.current);};
  }, []);

  // ── READ-STATE MODEL (owner spec Nov 19 2026) ─────────────────────────────
  //   unread incoming row            → RED border
  //   read before this open          → GREEN border
  //   read during this open (3s in) → neutral/white border
  //   reopen the thread later        → those rows now show GREEN
  // The 3-second delay is what clears the unread badge on the thread panel.
  const READ_DELAY_MS = 3000;
  const [justReadIds, setJustReadIds] = useState(() => new Set());
  useEffect(() => { setJustReadIds(new Set()); }, [conversationId]);

  const isUnreadForMe = useCallback((m) => {
    if (!m?.id) return false;
    const mine = String(m.sender_id || '') === String(currentUser?.id || '')
      && String(m.receiver_id || '') !== String(currentUser?.id || '');
    if (mine) return false; // own outgoing rows are never "unread" for me
    if (m.is_group) return !(Array.isArray(m.read_by) && m.read_by.includes(currentUser?.id));
    return !m.read;
  }, [currentUser?.id]);


  // Mark a single message as read by the current user (group → append read_by; 1:1 → read=true)
  const markMessageRead = useCallback(async (msg) => {
    if (!msg?.id || !currentUser?.id) return;
    // Don't mark own outgoing messages — EXCEPT self-messages (notes-to-self,
    // sender==receiver), which otherwise can never be cleared as read.
    if (msg.sender_id === currentUser.id && msg.receiver_id !== currentUser.id) return;
    try {
      if (msg.is_group) {
        const alreadyRead = Array.isArray(msg.read_by) && msg.read_by.includes(currentUser.id);
        if (alreadyRead) return;
        // RATE FIX (owner report Nov 6 2026): this did a GET + an UPDATE per
        // unread message, so opening a busy thread fired ~2 requests per row.
        // The thread rows are already fresh from the read that produced this
        // list, so the append is done straight from the message.
        const readBy = Array.from(new Set([...(msg.read_by || []), currentUser.id]));
        await base44.entities.Message.update(msg.id, { read_by: readBy });
      } else if (!msg.read && msg.receiver_id === currentUser.id) {
        await base44.entities.Message.update(msg.id, { read: true });
      }
    } catch (_e) {/* non-critical */}
  }, [currentUser?.id]);

  // OWNER SPEC (Nov 19 2026, shortened to 3s): 3 seconds after the thread is opened, every
  // unread row in it is marked read, the unread badge on the thread panel is
  // cleared, and the rows' borders go neutral. Rows read this way turn GREEN
  // the next time the thread is opened.
  useEffect(() => {
    if (!conversationId) return undefined;
    const unread = (messages || []).filter((m) => isUnreadForMe(m) && !justReadIds.has(String(m.id)));
    if (unread.length === 0) return undefined;
    const timer = window.setTimeout(async () => {
      const ids = unread.map((m) => String(m.id));
      setJustReadIds((prev) => {
        const next = new Set(prev);
        ids.forEach((id) => next.add(id));
        return next;
      });
      setMessages((prev) => (prev || []).map((m) => (ids.includes(String(m.id))
        ? {
            ...m,
            read: true,
            ...(m.is_group
              ? { read_by: Array.from(new Set([...(m.read_by || []), currentUser?.id])) }
              : {}),
          }
        : m)));
      await Promise.allSettled(unread.map((m) => markMessageRead(m)));
      if (onMessagesRead) onMessagesRead(unread.length);
      // Tell the thread list to drop its badge for this conversation right now
      // instead of waiting for the panel to be reopened.
      try {
        window.dispatchEvent(new CustomEvent('messagesMarkedRead', {
          detail: { conversationId, count: unread.length },
        }));
      } catch { /* noop */ }
    }, READ_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [conversationId, messages, justReadIds, isUnreadForMe, markMessageRead, onMessagesRead, currentUser?.id]);

  useEffect(() => {
    if (!conversationId) return;

    const fetchMessages = async () => {
      try {
        // IDB FIRST (owner directive Nov 4 2026): switching threads must not
        // spend an entity read. The cache paints instantly; a background read
        // reconciles at most once every 5 minutes per conversation.
        // currentUserId enables the participant-pair fallback (fix Nov 10 2026:
        // a thread must never open empty because its cached rows were written
        // before the conversation_id index carried plaintext).
        const allMessages = await loadConversationMessages({
          conversationId,
          otherUserId,
          currentUserId: currentUser?.id,
          force: false,
        });
        const visibleMessages = (allMessages || []).filter(
          (message) => !isHiddenSystemBroadcastMessageForThisDevice(message?.id)
        );
        setMessages(mergeMessages([], visibleMessages));

        // OWNER SPEC (Nov 19 2026): opening a thread no longer stamps it read
        // immediately. Unread rows keep a RED border while the thread is open
        // and are marked read 10 seconds later (see the delayed-read effect
        // below), which also clears the unread badge on the thread list.
      } catch (error) {
        console.error('Error fetching messages:', error);
      } finally {
        setIsLoading(false);
      }
    };

    fetchMessages();

    const handleRealtimeMessage = (payload) => {
      const event = payload?.detail || payload;
      const row = event?.data;
      if (isHiddenSystemBroadcastMessageForThisDevice(row?.id)) return;
      // OWNER REPORT (Nov 18 2026): an incoming row written without conversation_id
      // (older clients, patient/driver threads) was silently dropped here, so the
      // message never appeared until the thread was reopened. A 1:1 row that matches
      // this thread's participant pair is accepted and stamped with the conversation.
      const pairMatch = !!row && !group && otherUserId && (
        (String(row.sender_id || '') === String(currentUser?.id) && String(row.receiver_id || '') === String(otherUserId)) ||
        (String(row.sender_id || '') === String(otherUserId) && String(row.receiver_id || '') === String(currentUser?.id))
      );
      if (String(row?.conversation_id || '') !== String(conversationId) && !pairMatch) return;
      if (!row?.conversation_id) event.data = { ...row, conversation_id: conversationId };
      if (event.type === 'create' || event.type === 'update') {
        cacheMessages([event.data]).catch(() => {});
        setMessages((prev) => mergeMessages(prev, [event.data]));
        // The delayed-read effect picks this row up and stamps it after the
        // 10-second rule, so it shows a red (unread) border first.
      }
    };

    const unsubscribe = base44.entities.Message.subscribe(handleRealtimeMessage);
    window.addEventListener('messageRealtimeUpdate', handleRealtimeMessage);
    return () => {
      unsubscribe();
      window.removeEventListener('messageRealtimeUpdate', handleRealtimeMessage);
    };
  }, [conversationId, currentUser?.id, onMessagesRead, markMessageRead]);

  // New thread opened → forget the previous landing point.
  useEffect(() => {
    initialScrollDoneRef.current = false;
  }, [conversationId]);

  // First landing of a freshly opened thread: first unread, else the last message.
  useEffect(() => {
    if (isLoading || initialScrollDoneRef.current || !messages.length) return;
    const firstUnread = messages.find((m) => isUnreadForMe(m));
    const targetId = firstUnread?.id || null;
    requestAnimationFrame(() => {
      let landed = false;
      if (targetId && messageListRef.current) {
        const el = messageListRef.current.querySelector(`[data-message-id="${String(targetId)}"]`);
        if (el) {
          // OWNER SPEC (Nov 19 2026): align the first unread message to the TOP
          // of the thread window, so a long message or a run of unread rows is
          // read from its start instead of being centred mid-screen.
          el.scrollIntoView({ block: 'start', behavior: 'auto' });
          landed = true;
        }
      }
      if (!landed) messagesEndRef.current?.scrollIntoView({ block: 'end', behavior: 'auto' });
      initialScrollDoneRef.current = true;
    });
  }, [isLoading, messages, isUnreadForMe]);

  // Later arrivals still snap to the newest message (only after the first landing).
  useEffect(() => {
    if (!initialScrollDoneRef.current) return;
    scrollToBottom();
  }, [messages, scrollToBottom]);

  useEffect(() => {
    if (!autoFocus || isSystemUpdatesConversation || isLoading) return;
    shouldRestoreFocusRef.current = true;
    intentionalBlurRef.current = false;
    const t = window.setTimeout(() => {if (!isMobileRef.current) restoreInputFocus(0);}, 120);
    return () => window.clearTimeout(t);
  }, [autoFocus, isSystemUpdatesConversation, isLoading, restoreInputFocus]);

  useEffect(() => {
    if (!shouldRestoreFocusRef.current || isSending || isSystemUpdatesConversation) return;
    if (document.activeElement === inputRef.current) return;
    restoreInputFocus(isMobileRef.current ? 60 : 0);
  }, [messages.length, conversationId, isSending, isSystemUpdatesConversation, restoreInputFocus]);

  const handlePickImage = () => {
    if (isSending || isSystemUpdatesConversation) return;
    fileInputRef.current?.click();
  };

  const handleFileSelected = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      alert('Please select an image file.');
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      alert('Image is too large (max 15MB).');
      return;
    }
    const previewUrl = URL.createObjectURL(file);
    setPendingImage({ file, previewUrl });
    // Reset input so the same file can be re-selected
    e.target.value = '';
  };

  const removePendingImage = () => {
    if (pendingImage?.previewUrl) URL.revokeObjectURL(pendingImage.previewUrl);
    setPendingImage(null);
  };

  const handleSend = async () => {
    const trimmedText = newMessage.trim();
    if (isSending || isSystemUpdatesConversation) return;
    const hasImage = !!pendingImage;
    if (!trimmedText && !hasImage) return;

    setIsSending(true);
    try {
      // Upload image if present
      let attachmentUrl = '';
      if (hasImage) {
        try {
          attachmentUrl = await uploadImageFile(pendingImage.file);
        } catch (uploadErr) {
          console.error('Image upload failed:', uploadErr);
          alert('Failed to upload image. Please try again.');
          return;
        }
      }

      const createdMessage = await sendChatMessage({
        currentUser,
        conversationId,
        otherUserId,
        otherUserName,
        group: isGroupMode ? resolvedGroup : null,
        users,
        content: trimmedText,
        attachmentUrl,
        isImage: hasImage
      });

      if (createdMessage?.id) (async () => {
        let row = createdMessage;
        if (!row.conversation_id) row = { ...row, conversation_id: conversationId };
        await cacheMessages([row]).catch(() => {});
        notifyMessagesChanged({ conversationId });
      })();

      setNewMessage('');
      removePendingImage();
      // Dedupe + time order: the realtime create event may already have delivered
      // this row, and mergeMessages drops the duplicate instead of rendering it twice.
      // If the create response ever omits created_date, stamp it with the send time
      // (zone-marked) so the row cannot sort to time 0 and jump to the top of the
      // thread - the Dec 11 2026 report.
      if (createdMessage) {
        const row = createdMessage.created_date
          ? createdMessage
          : { ...createdMessage, created_date: new Date().toISOString() };
        setMessages((prev) => mergeMessages(prev, [row]));
      }
      shouldRestoreFocusRef.current = true;
      restoreInputFocus(isMobileRef.current ? 60 : 0);
    } catch (error) {
      console.error('Error sending message:', error);
    } finally {
      setIsSending(false);
    }
  };

  const [isDeleting, setIsDeleting] = useState(false);

  const handleDeleteMessage = async (msgId) => {
    if (!canDelete) return;
    if (!window.confirm('Delete this message for everyone?')) return;
    try {
      await base44.entities.Message.delete(msgId);
      setMessages((prev) => prev.filter((m) => m.id !== msgId));
    } catch (error) {
      console.error('Error deleting message:', error);
      window.alert('Could not delete that message.');
    }
  };

  // WHOLE THREAD (owner request Nov 4 2026): every message in this conversation,
  // both directions, removed for all participants.
  const handleDeleteThread = async () => {
    if (!canDelete || isDeleting) return;
    if (!window.confirm('Delete this entire conversation for everyone? This cannot be undone.')) return;
    setIsDeleting(true);
    try {
      const scope = new Map();
      const collect = (rows) => (rows || []).forEach((m) => { if (m?.id) scope.set(m.id, m); });
      if (isGroupMode) {
        collect(await base44.entities.Message.filter({ conversation_id: conversationId }, '-created_date', 500).catch(() => []));
      } else if (otherUserId) {
        collect(await base44.entities.Message.filter({ sender_id: currentUser?.id, receiver_id: otherUserId }, '-created_date', 500).catch(() => []));
        collect(await base44.entities.Message.filter({ sender_id: otherUserId, receiver_id: currentUser?.id }, '-created_date', 500).catch(() => []));
      }
      let deleted = 0;
      for (const id of scope.keys()) {
        try { await base44.entities.Message.delete(id); deleted += 1; } catch { /* keep going */ }
      }
      setMessages([]);
      if (deleted > 0) onThreadDeleted?.(conversationId);
      onBack?.();
    } catch (error) {
      console.error('Error deleting conversation:', error);
      window.alert('Could not delete that conversation.');
    } finally {
      setIsDeleting(false);
    }
  };

  const handleKeyPress = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  // Reset the auto-grown composer height when the field is emptied by a send.
  useEffect(() => {
    if (newMessage !== '') return;
    const el = inputRef.current;
    if (el && el.tagName === 'TEXTAREA') el.style.height = 'auto';
  }, [newMessage]);

  const canSend = !isSending && !isSystemUpdatesConversation && (newMessage.trim() || pendingImage);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-full bg-surface">
        <div className="animate-spin w-6 h-6 border-2 border-emerald-500 border-t-transparent rounded-full" />
      </div>);

  }

  // Group header display
  const headerName = isGroupMode ? resolvedGroup.name : otherUserName || 'Unknown User';
  const groupMemberCount = isGroupMode ? resolveGroupMemberIds(resolvedGroup, users).length : 0;

  return (
    /* OWNER REPORT (Dec 22 2026): "when an image is attached it stretches everything
       off the screen I can't even hit the send button." min-w-0 + overflow-x-hidden
       pin the panel to its parent's width so no child row can widen it. */
    <div className="flex flex-col h-full bg-surface min-w-0 overflow-x-hidden">
      {/* Header */}
      <div className="p-3 flex items-center gap-3 min-w-0 bg-surface" style={{ borderBottom: '1px solid var(--border-slate-200)' }}>
        {onBack &&
        <Button
          variant="ghost"
          size="icon"
          onMouseDown={() => {intentionalBlurRef.current = true;shouldRestoreFocusRef.current = false;}}
          onClick={onBack}
          className="lg:hidden">
          
            <ArrowLeft className="w-5 h-5 text-body-2" />
          </Button>
        }
        {isGroupMode ?
        <button
          type="button"
          onClick={() => setShowMembersSheet(true)}
          className="flex items-center gap-3 flex-1 text-left min-w-0">
          
            <div className="w-10 h-10 rounded-full flex items-center justify-center text-white font-semibold flex-shrink-0" style={{ background: 'linear-gradient(135deg, #6366f1, #8b5cf6)' }}>
              {(headerName || '?')[0].toUpperCase()}
            </div>
            <div className="min-w-0">
              <span className="font-semibold text-body block truncate">{headerName}</span>
              <span className="text-xs text-soft flex items-center gap-1">
                {groupMemberCount} member{groupMemberCount !== 1 ? 's' : ''}
                <Info className="w-3 h-3" />
              </span>
            </div>
          </button> :

        <>
            <div className="w-10 h-10 rounded-full bg-emerald-500 flex items-center justify-center text-white font-semibold">
              {(otherUserName || '?')[0].toUpperCase()}
            </div>
            <span className="font-semibold text-body flex-1 truncate">{otherUserName || 'Unknown User'}</span>
          </>
        }
        {canDelete && (
          <Button
            variant="ghost"
            size="icon"
            onClick={handleDeleteThread}
            disabled={isDeleting}
            title="Delete the whole conversation"
            className="ml-auto flex-shrink-0 hover:bg-red-50 dark:hover:bg-red-950/40"
          >
            {isDeleting ? <Loader2 className="w-4 h-4 animate-spin text-red-500" /> : <Trash2 className="w-4 h-4 text-red-500" />}
          </Button>
        )}
      </div>

      {/* Messages */}
      <div ref={messageListRef} className="flex-1 overflow-y-auto p-4 space-y-3" style={{ background: 'var(--bg-slate-50)' }}>
        {messages.length === 0 &&
        <div className="text-center py-8 text-soft">
            <p>{isGroupMode ? 'No messages yet — start the group conversation!' : 'No messages yet. Start the conversation!'}</p>
          </div>
        }

        {messages.map((msg, msgIndex) => {
          const isOwnMessage = msg.sender_id === currentUser?.id;
          // OWNER SPEC (Nov 19 2026): a date divider heads the first message of
          // every day so long threads are sectioned off by date.
          const msgDate = msg.created_date ? parseEntityTimestamp(msg.created_date) : null;
          const prevMsg = msgIndex > 0 ? messages[msgIndex - 1] : null;
          const prevDate = prevMsg?.created_date ? parseEntityTimestamp(prevMsg.created_date) : null;
          const dayKey = msgDate ? format(msgDate, 'yyyy-MM-dd') : null;
          const prevDayKey = prevDate ? format(prevDate, 'yyyy-MM-dd') : null;
          const showDateDivider = !!msgDate && dayKey !== prevDayKey;
          const today = new Date();
          const dividerLabel = !msgDate ? '' :
            dayKey === format(today, 'yyyy-MM-dd') ? 'Today' :
            dayKey === format(new Date(today.getTime() - 86400000), 'yyyy-MM-dd') ? 'Yesterday' :
            format(msgDate, 'EEE, MMM d, yyyy');
          // Stale (owner spec Oct 7 2026): messages older than 1 day render
          // with a red accent so drivers/dispatchers instantly see old info.
          const isStale = !!msg.created_date &&
            (Date.now() - parseEntityTimestamp(msg.created_date).getTime()) > 86400000;
          const isImage = msg.message_type === 'image' && msg.attachment_url;
          // OWNER SPEC (Nov 19 2026): border = read state.
          //   unread            -> red
          //   read this session -> neutral (white)
          //   read before open  -> green
          const justReadHere = justReadIds.has(String(msg.id));
          const incomingBorder = isOwnMessage
            ? (isStale ? '2px solid #ef4444' : null)
            : (isUnreadForMe(msg) && !justReadHere
              ? '2px solid #ef4444'
              : (justReadHere ? '2px solid transparent' : '2px solid #22c55e'));
          return (
            <React.Fragment key={msg.id}>
            {showDateDivider &&
            <div className="flex items-center gap-2 pt-2 pb-1" data-date-divider={dayKey}>
              <div className="flex-1 h-px" style={{ background: 'var(--border-slate-200)' }} />
              <span className="text-[11px] font-semibold uppercase tracking-wide px-1" style={{ color: 'var(--text-slate-500)' }}>{dividerLabel}</span>
              <div className="flex-1 h-px" style={{ background: 'var(--border-slate-200)' }} />
            </div>
            }
            <div data-message-id={msg.id} style={{ scrollMarginTop: '6px' }} className={`flex group ${isOwnMessage ? 'justify-end' : 'justify-start'}`}>
              {canDelete && isOwnMessage &&
              <button
                onClick={() => handleDeleteMessage(msg.id)}
                className="opacity-0 group-hover:opacity-100 p-1 mr-1 self-center rounded hover:bg-red-100 transition-all"
                title="Delete message">
                  <Trash2 className="w-3.5 h-3.5 text-red-400" />
                </button>
              }
              {isImage ?
              <MessageImageBubble
                message={msg}
                isOwnMessage={isOwnMessage}
                showSenderName={isGroupMode} /> :


              <div
                className="rounded-2xl px-4 py-2 rounded-bl-sm max-w-[85%] shadow-sm"
                style={{
                  background: isOwnMessage ? '#10b981' : 'var(--bg-white)',
                  color: isOwnMessage ? '#ffffff' : 'var(--text-slate-900)',
                  ...(incomingBorder ? { border: incomingBorder } : {})
                }}>
                
                  {isGroupMode && !isOwnMessage &&
                <p className="text-xs font-semibold mb-1" style={{ color: 'var(--text-slate-500)' }}>
                      {msg.sender_name || 'Unknown'}
                    </p>
                }
                  <p className="whitespace-pre-wrap break-words text-sm" style={{ fontFamily: "'Courier New', Courier, monospace" }}>{msg.content}</p>
                  <p className="text-xs mt-1" style={{ color: isStale ? '#ef4444' : (isOwnMessage ? 'rgba(255,255,255,0.7)' : 'var(--text-slate-400)') }}>
                    {msg.created_date && format(parseEntityTimestamp(msg.created_date), 'h:mm a')}{isStale}
                    {isOwnMessage && isGroupMode && msg.read_by && msg.read_by.length > 1 && ` • Read by ${msg.read_by.length - 1}`}
                    {isOwnMessage && !isGroupMode && msg.read && ' • Read'}
                  </p>
                </div>
              }
              {canDelete && !isOwnMessage &&
              <button
                onClick={() => handleDeleteMessage(msg.id)}
                className="opacity-0 group-hover:opacity-100 p-1 ml-1 self-center rounded hover:bg-red-100 transition-all"
                title="Delete message">
                  <Trash2 className="w-3.5 h-3.5 text-red-400" />
                </button>
              }
            </div>
            </React.Fragment>);

        })}
        <div ref={messagesEndRef} />
      </div>

      {/* Pending image preview bar */}
      {pendingImage &&
      <div className="px-3 pt-2 bg-surface min-w-0">
          <div className="flex items-center gap-2 rounded-xl border p-2 min-w-0" style={{ borderColor: 'var(--border-slate-200)', background: 'var(--bg-slate-50)' }}>
            <img src={pendingImage.previewUrl} alt="preview" className="w-12 h-12 flex-shrink-0 rounded-lg object-cover" />
            <span className="text-xs text-label flex-1 min-w-0 truncate">Image ready to send{newMessage.trim() ? ` — caption: ${newMessage.trim().slice(0, 40)}` : ''}</span>
            <Button variant="ghost" size="icon" onClick={removePendingImage} disabled={isSending} className="h-8 w-8">
              <X className="w-4 h-4 text-body-2" />
            </Button>
          </div>
        </div>
      }

      {/* Input */}
      <div
        className="px-3 pt-3 bg-surface"
        style={{
          borderTop: '1px solid var(--border-slate-200)',
          ...(composerSafeBottom ? { paddingBottom: `calc(${composerSafeBottom} + 0.75rem)` } : { paddingBottom: '0.75rem' }),
        }}>
        {/* OWNER SPEC (Nov 19 2026): as the composer grows taller the attach and
            send buttons stay pinned to the bottom edge of the footer instead of
            floating up with the text. */}
        <div className="flex items-end gap-2 min-w-0">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={handleFileSelected}
            className="hidden" />
          
          <Button
            variant="outline"
            size="icon"
            onClick={handlePickImage}
            disabled={isSending || isSystemUpdatesConversation}
            title="Attach image"
            className="flex-shrink-0">
            
            {isSending && pendingImage ? <Loader2 className="w-4 h-4 animate-spin" /> : <ImagePlus className="w-4 h-4 text-body-2" />}
          </Button>
          {/* OWNER SPEC (Nov 19 2026): the composer grows downward as the text
              reaches the end of the field instead of scrolling sideways. It
              wraps at the field width, auto-sizes to the content, and only
              scrolls once it hits the max height. */}
          <textarea
            ref={inputRef}
            rows={1}
            placeholder={isSystemUpdatesConversation ? "Replies are disabled for System Updates" : pendingImage ? "Add a caption (optional)..." : "Type a message..."}
            value={newMessage}
            onChange={(e) => {
              setNewMessage(e.target.value);
              const el = e.target;
              el.style.height = 'auto';
              el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
            }}
            onKeyDown={handleKeyPress}
            onFocus={() => {shouldRestoreFocusRef.current = true;intentionalBlurRef.current = false;lastFocusAtRef.current = Date.now();}}
            onBlur={(e) => {
              if (intentionalBlurRef.current) {shouldRestoreFocusRef.current = false;intentionalBlurRef.current = false;return;}
              const nextFocusedElement = e.relatedTarget;
              if (nextFocusedElement) {shouldRestoreFocusRef.current = false;return;}
              const recentlyFocused = Date.now() - lastFocusAtRef.current < 1500;
              if (recentlyFocused || isSending) {shouldRestoreFocusRef.current = true;restoreInputFocus(isMobileRef.current ? 80 : 0);} else
              {shouldRestoreFocusRef.current = false;}
            }}
            className="flex-1 min-w-0 resize-none rounded-md border border-input bg-transparent px-3 py-2 text-sm leading-5 shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            style={{ maxHeight: '140px', overflowY: 'auto', minHeight: '36px' }}
            disabled={isSending || isSystemUpdatesConversation} />
          
          <Button
            onMouseDown={() => {intentionalBlurRef.current = false;}}
            onClick={handleSend}
            disabled={!canSend}
            className="flex-shrink-0 bg-emerald-500 hover:bg-emerald-600">
            
            {isSending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          </Button>
        </div>
      </div>

      {showMembersSheet && isGroupMode &&
      <GroupMembersSheet
        group={resolvedGroup}
        currentUser={currentUser}
        appUsers={users}
        onLeave={(groupId) => {
          setShowMembersSheet(false);
          if (onBack) onBack();
        }}
        onDelete={(groupId) => {
          setShowMembersSheet(false);
          if (onBack) onBack();
        }}
        onMembersChanged={(nextGroup) => setResolvedGroup(nextGroup)}
        onClose={() => setShowMembersSheet(false)} />

      }
    </div>);

}

const areChatWindowPropsEqual = (prevProps, nextProps) => {
  return (
    prevProps.conversationId === nextProps.conversationId &&
    prevProps.otherUserId === nextProps.otherUserId &&
    prevProps.otherUserName === nextProps.otherUserName &&
    prevProps.group?.id === nextProps.group?.id &&
    prevProps.currentUser?.id === nextProps.currentUser?.id &&
    (prevProps.currentUser?.user_name || prevProps.currentUser?.full_name) === (nextProps.currentUser?.user_name || nextProps.currentUser?.full_name) &&
    prevProps.onBack === nextProps.onBack &&
    prevProps.onMessagesRead === nextProps.onMessagesRead &&
    prevProps.autoFocus === nextProps.autoFocus &&
    prevProps.composerSafeBottom === nextProps.composerSafeBottom);

};

export default memo(ChatWindow, areChatWindowPropsEqual);