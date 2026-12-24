import { base44 } from '@/api/base44Client';
import { globalFilters } from './globalFilters';

/**
 * RxAssist — LLM-backed assistant client (feature spec v1.0).
 *
 * Frontend contract:
 *   askRxAssist({ question, page, patientId?, patientName?, deliveryId?, storeId? })
 *     → { reply, escalation, usage }  (never throws for AI-unavailable — it
 *       returns { unavailable: true, message } so the caller can fall back to
 *       scripted mode gracefully).
 *
 * The proxy (backend function rxAssistChat) enforces auth, scope validation,
 * per-user conversations, the daily cap, and [ESCALATE] ticket routing.
 * This module only relays + times out at 30s with a graceful offline fallback.
 */

// A data question costs TWO agent calls (name the search, then word the result),
// so the panel waits 60s for those instead of 30s (owner request Dec 24 2026).
// The proxy keeps each agent call under 27s and answers from the exact result even
// if the second call fails, so this is a ceiling, not a typical wait.
const RXASSIST_TIMEOUT_MS = 60000;

let _availability = { unavailable: false, checkedAt: 0 };

function invokeWithTimeout(payload) {
  return Promise.race([
    base44.functions.invoke('rxAssistChat', payload),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('rxassist_timeout')), RXASSIST_TIMEOUT_MS)
    ),
  ]);
}

/**
 * Ask RxAssist a free-text question with optional entity context hints.
 * The hints are IDs matched locally (scoped) — the backend re-validates them
 * against the user's own permissions before fetching anything.
 */
export async function askRxAssist({ question, page, patientId, patientName, deliveryId, storeId, date, imageUrl } = {}) {
  const trimmed = String(question || '').trim();
  // OWNER REQUEST (Dec 21 2026): users must be able to upload a screenshot and
  // have the assistant explain what they are looking at. A screenshot on its own
  // is a valid question ("what am I looking at?"), so an image is enough to send.
  if (!trimmed && !imageUrl) return { unavailable: true, message: 'Empty question' };

  const payload = {
    question: trimmed || 'What am I looking at on this screen?',
    page: page || 'App',
  };
  // Screenshot for the vision pass. The proxy re-validates the host before it
  // fetches anything, so a tampered URL cannot make it read an arbitrary address.
  if (imageUrl) payload.imageUrl = String(imageUrl);
  if (patientId) payload.patientId = patientId;
  if (patientName) payload.patientName = patientName; // context label only — backend resolves by id
  if (deliveryId) payload.deliveryId = deliveryId;
  if (storeId) payload.storeId = storeId;
  // Optional date hint (YYYY-MM-DD) — used by the backend for schedule questions
  // ("who is scheduled today / for this date"). Defaults to today server-side.
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) payload.date = date;
  // SCOPE HINTS (owner request Dec 24 2026): a data search defaults to the city and
  // company the user is looking at in the sidebar. The proxy re-validates both
  // against the caller's own scope, so a hint can never widen access.
  try {
    const cityId = globalFilters.getSelectedCityId?.();
    const companyId = globalFilters.getSelectedCompanyId?.();
    if (cityId && cityId !== 'all') payload.cityId = cityId;
    if (companyId && companyId !== 'all') payload.companyId = companyId;
  } catch (_) { /* no sidebar pick — the proxy falls back to the account's own scope */ }

  try {
    const res = await invokeWithTimeout(payload);
    const data = res?.data ?? res;

    if (data?.reply) {
      _availability = { unavailable: false, checkedAt: Date.now() };
      return {
        reply: data.reply,
        escalation: data.escalation || null,
        // A validated write-action proposal. The proxy never executes it; the
        // panel shows a confirm card and the write happens on the user's tap.
        action: data.action || null,
        usage: data.usage || null,
      };
    }

    // Structured non-reply responses (cap reached, not configured, etc.)
    if (data?.error === 'daily_cap_reached') {
      return {
        unavailable: true,
        capped: true,
        usage: data.usage || null,
        message: data.message || "You've reached today's RxAssist message limit.",
      };
    }
    return {
      unavailable: true,
      message: data?.message || data?.error || 'RxAssist could not answer that.',
    };
  } catch (err) {
    const msg = String(err?.message || err);
    const timedOut = msg.includes('timeout');
    return {
      unavailable: true,
      message: timedOut
        ? 'RxAssist is taking a moment and did not respond in time.'
        : 'RxAssist is unavailable right now.',
    };
  }
}


/**
 * DATA-SEARCH QUESTIONS (owner report Dec 24 2026): "are there any deliveries with
 * a COD for $103.57 in the past week?" was answered with the scripted "Collecting
 * COD Payments" tutorial. The assistant had been given a record-search tool, but
 * when RxAssist could not answer (deploy window, timeout, cap) the panel fell
 * through to the keyword matcher, which saw the word COD and played a how-to. A
 * how-to is a wrong answer to a data question and reads as the assistant
 * ignoring what was asked. This recognises a question that is asking the
 * RECORDS something (a money amount, a time window plus a record noun, "how many",
 * "total", "who delivered") so the panel can say plainly it could not search
 * instead of teaching the wrong thing.
 */
export function looksLikeDataQuestion(text) {
  const t = String(text || '').toLowerCase().trim();
  if (t.length < 8) return false;
  // A how-to is a procedure question, even when it mentions the same nouns.
  if (/^(how (do|can|should|to)|what('| i)?s the (process|way|steps?)|show me how|teach|explain how|walk me through)/.test(t)) return false;
  const hasMoney = /\$\s?\d|\b\d+\.\d{2}\b/.test(t);
  const hasWindow = /\b(today|yesterday|tonight|this (week|month|year)|last (week|month|year)|past (day|week|month|year|\d+ (days?|weeks?|months?))|so far|since|between|in (january|february|march|april|may|june|july|august|september|october|november|december))\b/.test(t);
  const hasNoun = /\b(deliver(y|ies)|stops?|routes?|cods?|payments?|payroll|paid|pay ?stubs?|invoices?|drivers?|patients?|stores?|shifts?|km|kilomet(er|re)s?|mileage|refunds?|returns?|failed|completed)\b/.test(t);
  const asksCount = /\b(how many|how much|total|count|sum|average|number of|any|which|who|list|show me)\b/.test(t);
  if (hasMoney && hasNoun) return true;
  if (hasNoun && hasWindow && asksCount) return true;
  if (hasNoun && asksCount && /\b(for|by|of)\b.*\b(driver|store|city|company)\b|\b(robert|sharuk|erin|mathew|anna|jas|shawn|sandy|lisa|kyle)\b/.test(t)) return true;
  return false;
}

/** Coarse availability flag — if the last call failed, skip straight to scripted mode for a while. */
export function isRxAssistLikelyUnavailable(cooldownMs = 120000) {
  return _availability.unavailable && (Date.now() - _availability.checkedAt) < cooldownMs;
}

/**
 * Fire the owner/admin push notification for an escalation ticket created by
 * the proxy. Push is invoked client-side (authenticated) — the backend cannot
 * call other backend functions without a 403 (known platform limitation).
 */
export async function notifyOwnerOfEscalation(escalation, currentUser) {
  if (!escalation?.id) return;
  try {
    // Resolve admin/app-owner AppUsers to ping — they see the ticket in triage.
    const admins = (typeof window !== 'undefined' && Array.isArray(window.__appUsers))
      ? window.__appUsers.filter((u) => u && ((Array.isArray(u.app_roles) && u.app_roles.includes('admin')) || u.role === 'admin'))
      : [];
    const title = `RxAssist ${escalation.category === 'bug' ? 'bug report' : 'escalation'} (${escalation.priority})`;
    // OWNER REQUEST (Dec 21 2026): a forwarded bug report must say what the user
    // reported and what the screenshot showed, not just "new support ticket".
    // The screenshot itself is stored on the ticket (image_url) and shows in the
    // triage list; the notification carries the readable part.
    const parts = [
      escalation.user_words ? `They said: ${escalation.user_words}` : (escalation.summary || 'New support ticket'),
      escalation.screen ? `Screen: ${escalation.screen}` : null,
      escalation.vision_findings ? `Screenshot shows: ${escalation.vision_findings}` : null,
      escalation.has_image ? 'Screenshot attached to the ticket.' : null,
      `From ${currentUser?.user_name || 'a user'}`,
    ].filter(Boolean);
    const bodyText = parts.join(' · ').slice(0, 900);
    await Promise.all(
      admins
        .map((a) => a.user_id || a.id)
        .filter(Boolean)
        .map((uid) =>
          base44.functions.invoke('pushSendV2', {
            user_id: uid,
            title,
            body: bodyText,
            url: '/AdminUtilities',
            force: true,
            tag: `rxassist-escalation-${escalation.id}`,
            data: { ticket_id: escalation.id },
          }).catch(() => {})
        )
    );
  } catch { /* fire-and-forget — never block the chat */ }
}

/**
 * Close out a proposed write action. Called after the user confirms, cancels, or
 * the write itself fails, so the audit row always reaches a terminal status.
 * Never throws: a logging failure must not turn a successful edit into an error.
 */
export async function resolveRxAssistAction(action, status, result = '') {
  if (!action?.log_id) return false;
  try {
    await base44.entities.RxAssistActionLog.update(action.log_id, {
      status,
      result: String(result || '').slice(0, 500),
      resolved_at: new Date().toISOString(),
    });
    return true;
  } catch (_) {
    return false;
  }
}
