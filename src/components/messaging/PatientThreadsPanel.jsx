import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { base44 } from '@/api/base44Client';
import { Loader2, Send, Search, ArrowLeft, User, MessageSquare, Trash2 } from 'lucide-react';
import { format } from 'date-fns';
import { parseEntityTimestamp } from '@/components/utils/localTimeHelper';
import {
  loadPatientThreadMessages,
  sendStaffMessageToPatient,
  loadDriverPatientThreads,
  sendDriverMessageToPatient,
  sendStaffMessageToDriverThread,
  loadDriverDirectory,
  isPatientSender,
  staffStoreIds,
  staffSeesAllStores,
  patientConversationId,
  driverThreadConversationId,
  patientSenderId,
} from './patientThreads';
import {
  pruneMessageCache,
  cacheMessages,
  onMessagesChanged,
  readCachedPatientThread,
  loadPatientThread,
  markThreadRead,
  tempMessageId,
  commitSentMessage,
  isVisibleToUser,
  removeCachedMessages,
} from './messageCache';
import { searchPatientsIdb } from './patientSearchIdb';
import { offlineDB } from '@/components/utils/offlineDatabase';
import { userHasRole, isAppOwner } from '@/components/utils/userRoles';

/**
 * PatientThreadsPanel — staff side of the patient portal chat (owner build
 * Nov 2 2026). Lists patients of the staff member's store(s) with an unread
 * count, opens the thread, and pushes the reply to the patient's devices.
 */
// 30-second thread cache: switching patients (or tabs) must not cost a read.
const threadCache = new Map();

export default function PatientThreadsPanel({
  currentUser,
  stores = [],
  onUnreadCountChange,
  initialPatientId = null,
  // SEARCH LIVES ON THE TABS ROW (owner request Nov 4 2026) — the messaging
  // panel owns the query so it sits beside the Staff / Patients tabs.
  searchQuery: controlledSearch,
  onSearchChange,
  onSelectionChange,
}) {
  const [messages, setMessages] = useState([]);
  // SEARCH RESULTS (owner request Nov 3 2026): resolved from IndexedDB, scoped
  // by role — store sees its own patients, a driver only the patients on the
  // active route, an admin anyone.
  const [searchResults, setSearchResults] = useState([]);
  const [searchNote, setSearchNote] = useState('');
  const [selected, setSelected] = useState(null);
  // Tell the panel when a chat is open so the tabs-row search can step aside.
  useEffect(() => { onSelectionChange?.(!!selected); }, [selected, onSelectionChange]);
  const [localSearch, setLocalSearch] = useState('');
  const search = controlledSearch !== undefined ? controlledSearch : localSearch;
  const setSearch = onSearchChange || setLocalSearch;
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [thread, setThread] = useState([]);
  const [threadLoading, setThreadLoading] = useState(false);
  // THREAD PICKER (owner report Nov 3 2026): a patient thread and each
  // patient↔driver thread are separate conversations. They used to be merged
  // into one list, so a message sent to a driver looked like it went to the
  // pharmacy team, and every staff reply was forced into the store thread.
  const [driverDir, setDriverDir] = useState([]);
  const [storeRows, setStoreRows] = useState(stores || []);
  const unreadContributedRef = useRef(0);
  const endRef = useRef(null);
  const selectedRef = useRef(null);
  selectedRef.current = selected;
  const messagesRef = useRef([]);
  messagesRef.current = messages;
  // Helper keeps the deep-link effect dependency-free of the selected state.
  const patientIdHandled = (id) => selected?.id === id;

  // Store name for the push title — fetched once when the parent has no list.
  useEffect(() => {
    if ((stores || []).length > 0) { setStoreRows(stores); return; }
    let cancelled = false;
    base44.entities.Store.filter({}).then((rows) => {
      if (!cancelled) setStoreRows(rows || []);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [stores]);

  const storeName = useMemo(() => {
    const ids = staffStoreIds(currentUser);
    const match = (storeRows || []).find((s) => ids.includes(s.id));
    return match?.name || 'Your pharmacy';
  }, [currentUser, storeRows]);

  // DRIVERS (owner request Nov 2 2026): a driver only ever sees the patient
  // threads they are part of, and may message the patients on their own
  // deliveries. Dispatchers/admins keep the store-wide view.
  const isDriverMode = useMemo(
    () => userHasRole(currentUser, 'driver')
      && !userHasRole(currentUser, 'dispatcher')
      && !userHasRole(currentUser, 'admin'),
    [currentUser]
  );

  // A staff member sees a patient ONLY once a thread exists with them: the list
  // is built from thread messages, so the whole patient roster is never loaded
  // (that lookup per store was hammering the online patient table).
  // OWNER REPORT (Nov 25 2026): the driver's thread list showed "Patient" instead
  // of the patient's name. A row written without a real name (a notice row, or a
  // reply whose receiver_name fell back to the literal "Patient") used to win, so
  // the list had nothing better. Placeholder names are now ignored and the name is
  // resolved from the patients already cached on this device.
  const nameIndex = useRef(new Map());
  const [nameIndexVersion, setNameIndexVersion] = useState(0);
  useEffect(() => {
    let cancelled = false;
    offlineDB.getAll(offlineDB.STORES.PATIENTS).then((rows) => {
      if (cancelled) return;
      const map = new Map();
      (rows || []).forEach((p) => {
        const nm = String(p?.full_name || '').trim();
        if (p?.id && nm) map.set(String(p.id), nm);
      });
      nameIndex.current = map;
      setNameIndexVersion((v) => v + 1);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const isPlaceholderName = (name) => {
    const nm = String(name || '').trim();
    return !nm || /^(patient|driver|unknown)$/i.test(nm);
  };

  const patients = useMemo(() => {
    const byId = new Map();
    for (const m of messages || []) {
      const pid = m?.patient_id;
      if (!pid) continue;
      const nameFromRow = isPatientSender(m.sender_id) ? m.sender_name : m.receiver_name;
      const entry = byId.get(pid) || { id: pid, full_name: '', phone: '', store_id: m.store_id || '' };
      if (isPlaceholderName(entry.full_name) && !isPlaceholderName(nameFromRow)) entry.full_name = nameFromRow;
      if (!entry.store_id && m.store_id) entry.store_id = m.store_id;
      byId.set(pid, entry);
    }
    for (const entry of byId.values()) {
      if (isPlaceholderName(entry.full_name)) {
        const cached = nameIndex.current.get(String(entry.id));
        if (cached) entry.full_name = cached;
      }
    }
    return Array.from(byId.values());
  }, [messages, nameIndexVersion]);

  // Delivery.driver_id = AUTH user id, which is AppUser.user_id.
  const driverId = currentUser?.user_id || currentUser?.id;
  // OWNER RULE (Nov 25 2026): the App Owner is also an Admin and a driver, so a
  // driver-role user always sends to patients AS THEMSELVES, while keeping the
  // owner/admin privileges (delete, full store list). No identity picker.
  const sendsAsDriver = useMemo(
    () => isDriverMode || userHasRole(currentUser, 'driver'),
    [isDriverMode, currentUser],
  );
  // Both ids belong to this driver: a device whose AppUser row has no user_id
  // writes under its AppUser.id, and those threads must still show up here.
  const myDriverIds = useMemo(
    () => [currentUser?.user_id, currentUser?.id].filter(Boolean).map(String),
    [currentUser?.user_id, currentUser?.id],
  );
  const isMyDriverRow = useCallback(
    (m) => myDriverIds.includes(String(m?.driver_id || '')),
    [myDriverIds],
  );
  const searchMode = isDriverMode ? 'driver' : (staffSeesAllStores(currentUser) ? 'admin' : 'store');

  // RATE-LIMIT SAFE (owner report Nov 4 2026): a failed read used to resolve to
  // an EMPTY list, which wiped every thread off the panel and forced a manual
  // refresh. Now a failure keeps whatever is already on screen and retries once
  // after a short pause.
  const loadAll = useCallback(async (isRetry = false) => {
    if (!isRetry) setLoading((prev) => (messagesRef.current.length > 0 ? prev : true));
    const rows = isDriverMode
      ? await loadDriverPatientThreads(currentUser)
      : await loadPatientThreadMessages(currentUser);
    if (Array.isArray(rows)) {
      setMessages(rows);
      setLoading(false);
      return;
    }
    if (!isRetry) {
      setTimeout(() => { loadAllRef.current?.(true); }, 4000);
    }
    setLoading(false);
  }, [currentUser, isDriverMode]);

  const loadAllRef = useRef(null);
  loadAllRef.current = loadAll;
  useEffect(() => { loadAll(); pruneMessageCache().catch(() => {}); }, [loadAll]);

  // LOCAL SEARCH ONLY — IndexedDB, zero network calls, so typing never spends
  // the API rate budget.
  useEffect(() => {
    const q = String(search || '').trim();
    if (q.length < 2) { setSearchResults([]); setSearchNote(''); return undefined; }
    let cancelled = false;
    const timer = setTimeout(async () => {
      const res = await searchPatientsIdb({ user: currentUser, query: q, mode: searchMode, driverId });
      if (cancelled) return;
      setSearchResults(res?.patients || []);
      setSearchNote(res?.routeActive === false ? (res?.reason || '') : '');
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [search, currentUser, searchMode, driverId]);

  // Live updates: a new patient message bumps the unread badge immediately.
  useEffect(() => {
    let unsub = null;
    try {
      unsub = base44.entities.Message.subscribe((event) => {
        const row = event?.data || event?.payload || event;
        if (!row?.patient_id) return;
        // OWNER SPEC (Nov 24 2026): a driver↔patient thread is private to that
        // driver. The websocket fires for every Message row, so without this
        // filter the pharmacy team received the driver's patient chat live.
        if (event?.type !== 'delete' && !isVisibleToUser(row, currentUser)) return;
        // WS receipt → IDB write → local repaint. No network read.
        // OWNER SPEC (Nov 25 2026): a delete must be mirrored into IndexedDB on
        // every device, otherwise the next read repaints the deleted row.
        if (event?.type === 'delete') removeCachedMessages([row.id]).catch(() => {});
        else cacheMessages([row]).catch(() => {});
        setMessages((prev) => {
          if (event?.type === 'delete') return prev.filter((m) => m.id !== row.id);
          if (prev.some((m) => m.id === row.id)) return prev;
          return [row, ...prev];
        });
      });
    } catch { /* realtime optional */ }
    return () => { try { unsub?.(); } catch { /* noop */ } };
  }, []);

  // Local change bus: a WS message, a read flag or a sent row lands here, then
  // the thread repaints straight from IndexedDB — never from the entity API.
  useEffect(() => {
    const off = onMessagesChanged(async (detail) => {
      const rows = await readCachedPatientThread(selectedRef.current?.id, currentUser).catch(() => []);
      if (!selectedRef.current || rows.length === 0) { loadAllRef.current?.(); return; }
      const list = isDriverMode ? rows.filter(isMyDriverRow) : rows;
      setThread(list);
      threadCache.set(selectedRef.current.id, { at: Date.now(), rows: list });
      if (detail?.sent || detail?.read) loadAllRef.current?.();
    });
    return off;
  }, [currentUser, isDriverMode, driverId]);

  // Unread per patient, derived from the loaded patient-thread messages.
  const threadStats = useMemo(() => {
    const stats = new Map();
    for (const m of messages) {
      const pid = m.patient_id;
      if (!pid) continue;
      const entry = stats.get(pid) || { lastAt: 0, lastText: '', unread: 0 };
      const ts = new Date(parseEntityTimestamp?.(m.created_date) || m.created_date || 0).getTime() || 0;
      if (ts >= entry.lastAt) {
        entry.lastAt = ts;
        entry.lastText = m.content || '';
      }
      if (!m.read && isPatientSender(m.sender_id)) entry.unread += 1;
      stats.set(pid, entry);
    }
    return stats;
  }, [messages]);

  // Feed the panel's unread badge as a DELTA — the parent tracks a combined
  // staff + patient count through a setState-style callback.
  useEffect(() => {
    const total = Array.from(threadStats.values()).reduce((sum, s) => sum + (s.unread || 0), 0);
    const delta = total - unreadContributedRef.current;
    unreadContributedRef.current = total;
    if (delta !== 0) onUnreadCountChange?.((prev) => Math.max(0, (prev || 0) + delta));
  }, [threadStats, onUnreadCountChange]);

  const openThread = useCallback(async (patient) => {
    if (!patient?.id) return;
    // A second tap on the open thread closes it (owner request Nov 4 2026).
    if (selectedRef.current?.id === patient.id) { setSelected(null); setInput(''); return; }
    setSelected(patient);
    if (!isDriverMode) {
      loadDriverDirectory(patient.id)
        .then((dir) => setDriverDir(dir.drivers || []))
        .catch(() => setDriverDir([]));
    }
    // IDB FIRST — opening a thread never waits on (or spends) a network read.
    const cached = await readCachedPatientThread(patient.id, currentUser)
      .then((rows) => (isDriverMode ? rows.filter(isMyDriverRow) : rows))
      .catch(() => []);
    if (cached.length > 0) {
      setThread(cached);
      threadCache.set(patient.id, { at: Date.now(), rows: cached });
      setThreadLoading(false);
    } else {
      setThreadLoading(true);
    }
    try {
      const rows = await loadPatientThread({ user: currentUser, patientId: patient.id });
      const list = (rows || []).filter((m) => (isDriverMode ? isMyDriverRow(m) : true));
      if (list.length > 0 || cached.length === 0) {
        setThread(list);
        threadCache.set(patient.id, { at: Date.now(), rows: list });
      }
      // Opening the thread clears the unread badge for that patient (local first).
      const unread = list.filter((m) => !m.read && isPatientSender(m.sender_id));
      if (unread.length) {
        setMessages((prev) => prev.map((m) => (unread.some((u) => u.id === m.id) ? { ...m, read: true } : m)));
        markThreadRead(unread).catch(() => {});
      }
    } catch {
      /* keep whatever IDB gave us */
    } finally {
      setThreadLoading(false);
    }
  }, [isDriverMode, driverId, currentUser]);

  useEffect(() => {
    if (selected) endRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [selected, thread.length]);

  // Deep link (push notification / balloon): open the requested thread once the
  // patient list is available.
  const deepLinkRef = useRef('');
  useEffect(() => {
    if (!initialPatientId || patientIdHandled(initialPatientId) || loading) return;
    if (deepLinkRef.current === initialPatientId) return;
    const existing = (patients || []).find((p) => p.id === initialPatientId);
    if (existing) {
      deepLinkRef.current = initialPatientId;
      openThread(existing);
      return;
    }
    // Patient may not be in the loaded list (driver mode) — fetch directly.
    deepLinkRef.current = initialPatientId;
    base44.entities.Patient.get(initialPatientId)
      .then((row) => { if (row?.id) openThread(row); })
      .catch(() => {});
  }, [initialPatientId, loading, patients, openThread]);

  const handleSend = async () => {
    const text = input.trim();
    if (!text || sending || !selected) return;
    setSending(true);
    // OPTIMISTIC ROW (owner directive Nov 4 2026): the bubble appears from
    // IndexedDB the moment the server row returns, and the local copy is what
    // other devices replace on the WebSocket echo.
    const localId = tempMessageId();
    const optimistic = {
      id: localId,
      conversation_id: isDriverMode ? driverThreadConversationId(driverId, selected.id) : patientConversationId(selected.id),
      patient_id: selected.id,
      driver_id: sendsAsDriver ? driverId : (replyTargetDriverRef.current || ''),
      store_id: selected.store_id || '',
      sender_id: currentUser?.user_id || currentUser?.id || '',
      sender_name: currentUser?.full_name || currentUser?.user_name || 'Staff',
      receiver_id: patientSenderId(selected.id),
      receiver_name: selected.full_name || 'Patient',
      content: text,
      read: false,
      created_date: new Date().toISOString(),
      _pending: true,
    };
    setThread((prev) => {
      const next = [...prev, optimistic];
      threadCache.set(selected.id, { at: Date.now(), rows: next });
      return next;
    });
    setInput('');
    try {
      const pickedDriver = replyTargetDriver;
      const created = sendsAsDriver
        ? await sendDriverMessageToPatient({ user: currentUser, patient: selected, content: text, storeName })
        : pickedDriver
          ? await sendStaffMessageToDriverThread({
              user: currentUser,
              patient: selected,
              driverId: pickedDriver,
              driverName: (driverDir || []).find((d) => String(d.driver_id) === String(pickedDriver))?.driver_name,
              content: text,
              storeName,
            })
          : await sendStaffMessageToPatient({ user: currentUser, patient: selected, content: text, storeName });
      if (created?.id) {
        setThread((prev) => {
          const next = prev.map((m) => (m.id === localId ? created : m));
          threadCache.set(selected.id, { at: Date.now(), rows: next });
          return next;
        });
        commitSentMessage(created, localId).catch(() => {});
      }
    } catch {
      // Failed send: drop the optimistic bubble and hand the text back.
      setThread((prev) => prev.filter((m) => m.id !== localId));
      setInput(text);
    } finally {
      setSending(false);
    }
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const seen = new Set();
    const merged = [...(patients || []), ...(searchResults || [])].filter((p) => {
      if (!p?.id || seen.has(p.id)) return false;
      seen.add(p.id);
      return true;
    });
    const list = merged.filter((p) => {
      if (!q) return true;
      return (p.full_name || '').toLowerCase().includes(q) || (p.phone || '').includes(q);
    });
    // Patients with unread messages float to the top, then by recent activity.
    return list.sort((a, b) => {
      const ua = threadStats.get(a.id)?.unread || 0;
      const ub = threadStats.get(b.id)?.unread || 0;
      if (ua !== ub) return ub - ua;
      const ta = threadStats.get(a.id)?.lastAt || 0;
      const tb = threadStats.get(b.id)?.lastAt || 0;
      return tb - ta;
    });
  }, [patients, searchResults, search, threadStats]);

  // ONE CONVERSATION PER PATIENT (owner request Nov 4 2026): the pharmacy-team /
  // driver pill picker belongs to the PATIENT's own screen only. Staff see every
  // message for the patient in one list; a reply goes back into the thread the
  // patient used most recently (driver thread if that is where they wrote).
  const visibleThread = useMemo(() => {
    const rows = [...(thread || [])];
    rows.sort((a, b) => (parseEntityTimestamp(a?.created_date)?.getTime() || 0) - (parseEntityTimestamp(b?.created_date)?.getTime() || 0));
    return rows;
  }, [thread]);

  const replyTargetDriver = useMemo(() => {
    const last = visibleThread[visibleThread.length - 1];
    return last?.driver_id ? String(last.driver_id) : null;
  }, [visibleThread]);

  const replyTargetDriverRef = useRef(null);
  useEffect(() => { replyTargetDriverRef.current = replyTargetDriver; }, [replyTargetDriver]);

  const labelForRow = useCallback((m) => {
    // OWNER REPORT (Nov 25 2026): a delivery notice he created as a driver/admin
    // still read "To pharmacy team". A store-side notice is not a pharmacy-team
    // message: it is the automatic Rx delivery update, credited to the driver who
    // created the stop when that driver is known.
    const isNotice = String(m?.sender_id || '').startsWith('store:');
    if (!m?.driver_id) {
      if (!isNotice) return 'pharmacy team';
      const who = String(m?.sender_name || '').trim();
      const named = who && !/^your pharmacy$/i.test(who);
      return named ? `delivery update · ${who}` : 'delivery update';
    }
    return (driverDir || []).find((d) => String(d.driver_id) === String(m.driver_id))?.driver_name
      || m.receiver_name
      || m.sender_name
      || 'driver';
  }, [driverDir]);

  // HEADER (owner request Nov 4 2026): no "Your Pharmacy team" subtitle. This is
  // simply the conversation with the patient; the phone number is the only
  // secondary detail worth showing.
  const activeThreadName = selected?.phone || '';

  // DELETE (owner request Nov 4 2026): ONLY the AppOwner may remove a patient
  // message or a whole patient thread from the pharmacy side.
  const canDelete = isAppOwner(currentUser);
  const deleteMessage = async (m) => {
    if (!canDelete || !m?.id) return;
    if (!window.confirm('Delete this message for everyone?')) return;
    try {
      await base44.entities.Message.delete(m.id);
      await removeCachedMessages([m.id]).catch(() => {});
      setThread((prev) => prev.filter((x) => x.id !== m.id));
      setMessages((prev) => prev.filter((x) => x.id !== m.id));
      // Last message gone → the conversation no longer exists, so close it.
      const remaining = (visibleThread || []).filter((v) => v.id !== m.id);
      if (remaining.length === 0) {
        setSelected(null);
        setThread([]);
        setInput('');
        loadAllRef.current?.();
      }
    } catch { window.alert('Could not delete that message.'); }
  };
  const deleteVisibleThread = async () => {
    if (!canDelete || !selected || visibleThread.length === 0) return;
    if (!window.confirm("Delete this patient's whole conversation for everyone? This cannot be undone.")) return;
    try {
      let deleted = 0;
      for (const m of visibleThread) {
        try { await base44.entities.Message.delete(m.id); deleted += 1; } catch { /* keep going */ }
      }
      const deletedIds = new Set(visibleThread.map((v) => v.id));
      await removeCachedMessages([...deletedIds]).catch(() => {});
      setMessages((prev) => prev.filter((x) => !deletedIds.has(x.id)));
      // OWNER SPEC (Nov 24 2026): the thread and message panels must reflect the
      // delete immediately — an empty conversation must not stay on screen.
      setSelected(null);
      setThread([]);
      setInput('');
      loadAllRef.current?.();
    } catch { window.alert('Could not delete that thread.'); }
  };

  // TWO-PANE LAYOUT (owner request Nov 4 2026): the Patients side now mirrors
  // the Staff side — thread list on the left, the selected thread on the right.
  // On phones the list is replaced by the chat until Back is tapped.
  const chatPane = selected ? (
      <div className="flex flex-col h-full w-full min-h-0">
        <div className="flex items-center gap-2 px-3 py-2 border-b border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
          <button onClick={() => { setSelected(null); setInput(''); }} className="lg:hidden w-8 h-8 rounded-lg flex items-center justify-center bg-slate-100 dark:bg-slate-800" aria-label="Back">
            <ArrowLeft className="w-4 h-4 text-slate-500 dark:text-slate-400" />
          </button>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold truncate text-slate-900 dark:text-slate-100">{selected.full_name}</p>
            {activeThreadName && (
              <p className="text-xs text-slate-400 dark:text-slate-500 truncate">{activeThreadName}</p>
            )}
          </div>

          {canDelete && (
            <button
              onClick={deleteVisibleThread}
              className="w-8 h-8 rounded-lg flex items-center justify-center bg-slate-100 dark:bg-slate-800 hover:bg-red-50 dark:hover:bg-red-950/40"
              aria-label="Delete this conversation"
              title="Delete this whole conversation"
            >
              <Trash2 className="w-4 h-4 text-red-500" />
            </button>
          )}
        </div>

        <div className="flex-1 overflow-y-auto px-3 py-3 space-y-2 bg-slate-50 dark:bg-slate-950/40">
          {threadLoading ? (
            <div className="flex items-center justify-center h-full"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>
          ) : visibleThread.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-full text-center gap-1 px-6">
              <MessageSquare className="w-7 h-7 text-slate-300 dark:text-slate-600" />
              <p className="text-sm text-slate-500 dark:text-slate-400">No messages yet</p>
              <p className="text-xs text-slate-400 dark:text-slate-500">Send the first message — it is pushed to the patient's devices.</p>
            </div>
          ) : (
            visibleThread.map((m) => {
              const fromPatient = isPatientSender(m.sender_id);
              const ts = parseEntityTimestamp?.(m.created_date) || m.created_date;
              return (
                <div key={m.id} className={`flex items-center gap-1 ${fromPatient ? 'justify-start' : 'justify-end'}`}>
                  {canDelete && fromPatient && (
                    <button
                      onClick={() => deleteMessage(m)}
                      className="w-6 h-6 flex-shrink-0 rounded-full flex items-center justify-center text-slate-300 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-950/40"
                      aria-label="Delete message"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  )}
                  <div className={`max-w-[80%] rounded-2xl px-3 py-2 text-sm shadow-sm ${
                    fromPatient
                      ? 'bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 rounded-bl-sm'
                      : 'bg-blue-600 text-white rounded-br-sm'
                  }`}>
                    {/* With one merged conversation the destination still has
                        to be obvious, so each outgoing row names its thread. */}
                    {!fromPatient && !isDriverMode && (
                      <p className="text-[10px] font-medium text-blue-100 mb-0.5">To {labelForRow(m)}</p>
                    )}
                    {/* OWNER REPORT (Nov 25 2026): black text on the blue bubble
                        was unreadable, so the outgoing text colour is explicit. */}
                    <p className="whitespace-pre-wrap break-words" style={{ color: fromPatient ? undefined : '#ffffff' }}>{m.content}</p>
                    <p className={`mt-1 text-[10px] ${fromPatient ? 'text-slate-400 dark:text-slate-500' : 'text-blue-100'}`}>
                      {ts ? format(new Date(ts), 'MMM d, h:mm a') : ''}
                    </p>
                  </div>
                  {canDelete && !fromPatient && (
                    <button
                      onClick={() => deleteMessage(m)}
                      className="w-6 h-6 flex-shrink-0 rounded-full flex items-center justify-center text-slate-300 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-950/40"
                      aria-label="Delete message"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  )}
                </div>
              );
            })
          )}
          <div ref={endRef} />
        </div>

        <div className="flex flex-col gap-1 px-3 py-2 border-t border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
          <div className="flex items-center gap-2">
          {/* OWNER SPEC (Nov 19 2026): composer grows downward with the text
              instead of scrolling sideways, capped then scrolls. */}
          <textarea
            rows={1}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              const el = e.target;
              el.style.height = 'auto';
              el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
            }}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); } }}
            placeholder={`Message ${selected.full_name || 'patient'}...`}
            className="flex-1 resize-none px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-sm text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 outline-none focus:border-blue-500"
            style={{ maxHeight: '140px', overflowY: 'auto', minHeight: '40px' }}
          />
          <button
            onClick={handleSend}
            disabled={!input.trim() || sending}
            className="h-10 w-10 rounded-lg bg-blue-600 text-white flex items-center justify-center disabled:opacity-50"
            aria-label="Send message"
          >
            {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          </button>
          </div>
        </div>
      </div>
  ) : (
    <div className="flex-1 flex flex-col items-center justify-center bg-slate-50 dark:bg-slate-950/40 text-slate-500 dark:text-slate-400 px-6 text-center gap-1">
      <MessageSquare className="w-7 h-7 text-slate-300 dark:text-slate-600" />
      <p className="text-sm">Select a patient to start messaging</p>
      <p className="text-xs text-slate-400 dark:text-slate-500">Threads appear here once you have messaged a patient.</p>
    </div>
  );

  return (
    <div className="flex h-full w-full overflow-hidden">
      {/* LEFT: patient thread list */}
      <div className={`w-full lg:w-80 flex-shrink-0 border-r border-slate-200 dark:border-slate-700 flex-col ${selected ? 'hidden lg:flex' : 'flex'}`}>
      <div className={controlledSearch !== undefined ? 'hidden' : 'p-2 border-b border-slate-200 dark:border-slate-700'}>
        <div className="flex items-center gap-2 px-2 h-9 rounded-lg bg-slate-100 dark:bg-slate-800">
          <Search className="w-4 h-4 text-slate-400" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={isDriverMode ? 'Search your route patients' : 'Search your patients'}
            className="flex-1 bg-transparent text-sm outline-none text-slate-700 dark:text-slate-200"
          />
        </div>
      </div>

      <div className="flex-1 overflow-y-auto">
        {loading ? (
          <div className="flex items-center justify-center h-full"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full text-center gap-1 px-6">
            <User className="w-7 h-7 text-slate-300 dark:text-slate-600" />
            <p className="text-sm text-slate-500 dark:text-slate-400">No patients found</p>
            <p className="text-xs text-slate-400 dark:text-slate-500 text-center">
              {searchNote || (search.trim().length >= 2
                ? 'Search runs on this device only.'
                : 'Threads appear once you have messaged a patient.')}
            </p>
          </div>
        ) : (
          filtered.map((p) => {
            const stats = threadStats.get(p.id);
            const unread = stats?.unread || 0;
            return (
              <button
                key={p.id}
                onClick={() => openThread(p)}
                aria-pressed={selected?.id === p.id}
                className={`w-full text-left px-3 py-2.5 flex items-center gap-2 border-b border-slate-200 dark:border-slate-700 last:border-b-0 border-l-2 ${selected?.id === p.id
                  ? 'bg-blue-50 dark:bg-blue-900/25 border-l-blue-600'
                  : 'border-l-transparent hover:bg-slate-50 dark:hover:bg-slate-800'}`}
              >
                <div className="w-8 h-8 rounded-full bg-slate-200 dark:bg-slate-700 flex items-center justify-center flex-shrink-0">
                  <User className="w-4 h-4 text-slate-500 dark:text-slate-300" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium truncate text-slate-900 dark:text-slate-100">{p.full_name || 'Patient'}</p>
                  <p className="text-xs text-slate-400 dark:text-slate-500 truncate">
                    {stats?.lastText || (p.portal_login_count > 0 ? 'Uses the patient portal' : p.phone || '')}
                  </p>
                </div>
                {unread > 0 && (
                  <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-red-600 text-white text-[10px] font-bold flex items-center justify-center">
                    {unread > 9 ? '9+' : unread}
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>
      </div>

      {/* RIGHT: the selected thread */}
      <div className={`flex-1 min-w-0 ${selected ? 'flex flex-col' : 'hidden lg:flex lg:flex-col'}`}>
        {chatPane}
      </div>
    </div>
  );
}