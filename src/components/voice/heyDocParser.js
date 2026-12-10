/**
 * Hey Doc — voice command parser (Phase 1: stop info + calls).
 *
 * Pure functions only: takes a raw transcript, returns a typed intent.
 * Matching/normalizing is deliberately lenient — delivery-truck noise,
 * accents and engine mishearings are the norm, so we match on word
 * presence rather than exact phrases.
 *
 * Phase 2 will extend this with 'optimize_route' and Phase 3 with the
 * confirm-gated stop actions (complete / fail / return).
 */

const normalize = (raw) =>
  String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

// Words a driver may use for the assigned pickup store
const STORE_WORDS = /^(store|pharmacy|shop|pickup|pickup store|drug store|drugstore)$/;

/**
 * @returns {{type:'none'}} nothing usable in the transcript
 * @returns {{type:'info', field:'name'|'address'|'phone'|'notes'|'all'}} stop info query
 * @returns {{type:'help'}} list available commands
 *  @returns {{type:'complete_stop'|'fail_stop'|'return_stop'}} stop actions (hook asks for a yes/no confirm first)
 * @returns {{type:'optimize_route'}} run the silent route re-optimization
 * @returns {{type:'call_store'}} call the current delivery's pickup store
 * @returns {{type:'call_name', name:string}} call a person/store by name
 * @returns {{type:'unknown'}} speech captured but no command recognized
 */
// ── Spoken values (voice value writes, v2.52.016) ───────────────────────────
// The driver says "five dollars", "three fifty", "twelve ninety nine" or just
// "5.50". Digits win; otherwise the word numbers below carry the money.
const WORD_NUM = {
  zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
  fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60,
  seventy: 70, eighty: 80, ninety: 90,
};

const wordsToNumber = (phrase) => {
  const words = String(phrase || '').toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  let total = 0;
  let current = 0;
  let seen = false;
  for (const w of words) {
    if (w === 'and') continue;
    if (w in WORD_NUM) { current += WORD_NUM[w]; seen = true; continue; }
    if (w === 'hundred') { current = (current || 1) * 100; seen = true; continue; }
    if (w === 'thousand') { total += (current || 1) * 1000; current = 0; seen = true; continue; }
  }
  if (!seen) return null;
  return total + current;
};

/**
 * Read a spoken money amount. "five dollars", "five bucks", "three fifty",
 * "twelve ninety nine", "$5.50", "5.50", "twenty". Returns dollars or null.
 */
export const parseSpokenMoney = (rawText) => {
  const text = String(rawText || '').toLowerCase();
  const dotted = text.match(/(\d+)\s*(?:\.|dollars?\s+and)\s*(\d{1,2})?/);
  if (dotted && /\.|dollars? and/.test(text)) {
    const d = Number(dotted[1]);
    const c = dotted[2] === undefined ? 0 : Number(dotted[2]);
    if (Number.isFinite(d)) return Math.round((d + (Number.isFinite(c) ? c / 100 : 0)) * 100) / 100;
  }
  const plain = text.match(/\$?\s*(\d+(?:\.\d{1,2})?)/);
  if (plain) {
    const n = Number(plain[1]);
    if (Number.isFinite(n)) return n;
  }
  // "three fifty" / "twelve ninety nine": a tens word after the first number
  const twoPart = text.match(/\b([a-z]+)\s+([a-z]+)\s*(?:dollars?|bucks)?\b/);
  if (twoPart) {
    const first = WORD_NUM[twoPart[1]];
    const second = WORD_NUM[twoPart[2]];
    if (Number.isFinite(first) && Number.isFinite(second) && second >= 10 && second < 100) {
      return Math.round((first + second / 100) * 100) / 100;
    }
  }
  const n = wordsToNumber(text.replace(/dollars?|bucks|cents?/g, ' '));
  return Number.isFinite(n) ? n : null;
};

/**
 * Read a unit + buzzer pair. The owner's rule: the buzzer lives in the unit
 * number field with the word Buzz between them, and both spoken shapes mean
 * the same thing — "update the unit number to 101 Buzz 123" and "update the
 * unit number to 101 with a buzzer code of 123".
 */
export const parseUnitAndBuzz = (rawText) => {
  const text = String(rawText || '').toLowerCase();
  const buzzFirst = text.match(/buzz(?:er)?\s*(?:code\s*)?(?:is|to|of)?\s*([a-z0-9]{1,8})/);
  const unitFirst = text.match(/unit\s*(?:number\s*)?(?:is|to|of)?\s*([a-z0-9]{1,8})/);
  const bare = text.match(/(?:^|\s)([a-z]?\d{1,5}[a-z]?)(?=\s|$)/);
  const unit = (unitFirst ? unitFirst[1] : (bare ? bare[1] : '')) || '';
  const buzz = buzzFirst ? buzzFirst[1] : '';
  const cleanUnit = /^\d/.test(unit) || /^[a-z]\d/i.test(unit) ? unit.toUpperCase().replace(/^([A-Z])(\d)/, '$1$2') : '';
  const cleanBuzz = buzz && buzz !== cleanUnit.toLowerCase() ? buzz : '';
  return { unit: cleanUnit, buzz: cleanBuzz };
};

// Preference and delivery-option vocabularies. dont_ring_bell is tested before
// ring_bell because "don't ring the bell" contains "ring the bell".
const PATIENT_PREFS = [
  { field: 'dont_ring_bell', re: /\bdon\s*t\s+ring\b|\bdo\s+not\s+ring\b|\bno\s+bell\b/ },
  { field: 'ring_bell', re: /\bring\s+(?:the\s+)?bell\b/ },
  { field: 'call_upon_arrival', re: /\bcall\s+(?:up)?on\s+arrival\b|\bcall\s+(?:when|on)\s+(?:i\s+)?arriv/ },
  { field: 'mailbox_ok', re: /\bmail\s?box\b/ },
  { field: 'back_door', re: /\bback\s+door\b/ },
];

const DELIVERY_OPTIONS = [
  { field: 'fridge_item', re: /\bfridge\b|\bkeep\s+(?:it\s+)?cold\b|\brefrigerat/ },
  { field: 'oversized', re: /\boversize[d]?\b|\bbig\s+(?:package|parcel)\b/ },
  { field: 'signature_needed', re: /\bsignature\b|\bsign\s+for\b/ },
  { field: 'first_delivery', re: /\bfirst\s+delivery\b/ },
  { field: 'no_charge', re: /\bno\s+charge\b/ },
];

const OFF_WORDS = /\b(?:off|remove|clear|disable|disable d|untick|uncheck|no|without|cancel)\b/;
const ON_WORDS = /\b(?:on|add|enable|tick|check|set|put|yes|mark)\b/;

/**
 * Spoken target for a value write. Only these shapes count, so a phrase like
 * "turn on call on arrival" is not mistaken for a target called "call on
 * arrival": "for stop 6", "on stop 6", "for Dianne", "for the store".
 */
const extractTarget = (text) => {
  const m = text.match(/\bfor\s+stop\s*(?:number\s*)?(\d{1,3})\b/)
    || text.match(/\b(?:on|at)\s+stop\s*(?:number\s*)?(\d{1,3})\b/)
    || text.match(/\bfor\s+(?:the\s+)?([a-z][a-z ]{1,30}?)(?=\s+(?:to|is|as|with|please|now)\b|$)/);
  if (!m) return null;
  const v = (m[1] || '').trim();
  return v || null;
};

export const parseHeyDocCommand = (rawText) => {
  let text = normalize(rawText);
  if (!text) return { type: 'none', text: rawText };
  // Strip a leading wake phrase if the engine caught it
  text = text.replace(/^(hey doc|hey talk|a doc|hey ,?doc)\s*/, '').trim();
  if (!text) return { type: 'none', text: rawText };

  // ── Help intent ───────────────────────────────────────
  // "what can I say", "what commands", "help", "what are my options"
  // Checked first: these phrases must never bleed into info/call matching.
  if (/\bhelp\b|\bwhat can (i|you) (say|do)\b|\bwhat commands?\b|\bcommands? (are )?available\b|\bwhat are my options\b|\blist (the )?commands\b/.test(text)) {
    return { type: 'help', text: rawText };
  }

  // ── Duty status (voice phrase set, v2.52.012) ──────────────────────
  // Checked before the stop actions because "start my break" and "I'm done for
  // the day" both read like stop words otherwise. Duty is the driver's OWN
  // status; the hook routes it through the real toggle so its guards decide.
  if (/\b(?:go|going|back|put me)\s+on\s+duty\b|\bon\s+duty\b|\bstart (?:my )?shift\b|\bclock in\b/.test(text)) {
    return { type: 'duty_on', text: rawText };
  }
  if (/\b(?:go|going|get|end|ending|finish(?:ing)?)\s+off\s+duty\b|\boff\s+duty\b|\bend (?:my )?shift\b|\bdone for the day\b|\bclock out\b/.test(text)) {
    return { type: 'duty_off', text: rawText };
  }
  if (/\b(?:take|taking|start|starting|go|going|need)\s+(?:a\s+|my\s+)?break\b|\bon\s+break\b|\bbreak time\b/.test(text)) {
    return { type: 'duty_break', text: rawText };
  }

  // ── Update GPS (stop coordinates from the live position) ────────────
  if (/\b(?:update|set|fix|refresh|move)\b.*\b(?:gps|location)\b/.test(text)) {
    return { type: 'update_gps', text: rawText };
  }

  // ── Support ticket (voice asks the AI to raise it) ──────────────────
  // Owner: "the voice assistant should be able to communicate with the AI
  // assistant with regards to creating or pushing a support ticket to the app
  // owner." The hook forwards the whole sentence to the AI, which owns the
  // ticket action, so nothing is filed from the parser.
  if (/\bsupport\s+ticket\b|\b(?:create|raise|open|push|file|send)\b.*\bticket\b|\breport\s+(?:a\s+)?(?:problem|issue|bug)\b|\btell\s+(?:the\s+)?(?:owner|admin)\b/.test(text)) {
    return { type: 'ticket', text: rawText };
  }

  // ── Value writes (VOICE owns these; the AI only reads them back) ─────
  // OWNER SPLIT (10 Dec 2026). Checked before the stop actions and before the
  // info queries, because "update the phone number to ..." contains both a
  // write verb and the word "phone". No name in the sentence means the stop
  // the driver is on; a stop number or a stop name overrides that.
  const writeVerb = /\b(?:change|update|set|make|add|remove|clear|delete|correct|fix|put|turn|switch)\b/.test(text);
  const writeTarget = extractTarget(text);

  if (writeVerb && /\bcod\b|\bcash\s+on\s+delivery\b|\bcollected\s+(?:type|as)\b|\bcollection\s+type\b/.test(text)) {
    if (/\b(?:type|method|tender|collect(?:ed|ion)?\s+(?:type|as))\b/.test(text)) {
      const typeWord = text.match(/\b(cash|debit|credit|cheque|check|e[\s-]?transfer|interac)\b/);
      if (typeWord) {
        const raw = typeWord[1].replace(/[\s-]/g, '');
        const value = /^check$/i.test(raw) ? 'Cheque'
          : /^e?transfer$|^interac$/i.test(raw) ? 'E-Transfer'
          : raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
        return { type: 'set_cod_type', value, target: writeTarget, text: rawText };
      }
    }
    const clearAll = /\b(?:clear|remove|delete|wipe|take\s+off|drop)\b/.test(text) && !/\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|hundred)\b/.test(text);
    const op = clearAll ? 'clear' : /\badd\b|\bmore\b/.test(text) ? 'add' : /\bremove\b|\btake\b|\bdrop\b/.test(text) ? 'remove' : 'set';
    const value = clearAll ? 0 : parseSpokenMoney(text);
    if (value !== null) return { type: 'set_cod_amount', op, value, target: writeTarget, text: rawText };
  }

  if (writeVerb && /\bphone\b|\bphone\s+number\b/.test(text)) {
    const spoken = text.match(/\b(?:to|is|as)\s+(.+)$/);
    const digits = (spoken ? spoken[1] : text).replace(/[^0-9]/g, '');
    // A trailing "for Dianne" is common for a phone write, so fall back to the
    // whole sentence when the prefix has no target (digits never look like a name).
    const phonePrefix = spoken ? text.slice(0, spoken.index) : text;
    const phoneTarget = extractTarget(phonePrefix) || extractTarget(text);
    if (digits.length >= 7) return { type: 'set_phone', value: digits, target: phoneTarget, text: rawText };
    const wordy = wordsToNumber((spoken ? spoken[1] : '').replace(/[^a-z ]/g, ' '));
    if (Number.isFinite(wordy) && String(wordy).length >= 7) {
      return { type: 'set_phone', value: String(wordy), target: phoneTarget, text: rawText };
    }
  }

  if (writeVerb && /\bunit\b|\bbuzz(?:er)?\b/.test(text)) {
    const { unit, buzz } = parseUnitAndBuzz(text);
    if (unit || buzz) return { type: 'set_unit', unit, buzz, target: writeTarget, text: rawText };
  }

  if (writeVerb && /\bnotes?\b|\bcomments?\b|\binstructions?\b/.test(text)) {
    const spoken = text.match(/\b(?:to|says?|saying|is|that\s+says|reads?)\s+(.+)$/);
    if (spoken && spoken[1].trim()) {
      const value = spoken[1].trim();
      const isDeliveryNote = /\b(?:delivery|driver)\s+notes?\b|\bdelivery\s+instructions?\b/.test(text);
      // The target can only come from the part before the note text, or a note
      // like "leave at the side door" would be read as a stop name.
      const prefix = text.slice(0, spoken.index);
      return { type: isDeliveryNote ? 'set_delivery_notes' : 'set_patient_notes', value, target: extractTarget(prefix), text: rawText };
    }
  }

  if (writeVerb) {
    const pref = PATIENT_PREFS.find((p) => p.re.test(text));
    if (pref) {
      const on = pref.field === 'dont_ring_bell' ? !OFF_WORDS.test(text) : (OFF_WORDS.test(text) ? false : true);
      return { type: 'set_patient_pref', field: pref.field, on, target: writeTarget, text: rawText };
    }
    const option = DELIVERY_OPTIONS.find((o) => o.re.test(text));
    if (option) {
      const on = OFF_WORDS.test(text) ? false : (ON_WORDS.test(text) ? true : true);
      return { type: 'set_delivery_option', field: option.field, on, target: writeTarget, text: rawText };
    }
  }

  // ── Navigate (hand off to the maps app) ────────────────────────────
  if (/\bnavigat(?:e|ion)\b|\bdirections?\b|\btake me there\b|\bopen (?:the )?maps?\b|\bget me there\b/.test(text)) {
    return { type: 'navigate', text: rawText };
  }

  // ── Stop lifecycle that is not complete/fail/return ─────────────────
  // restart and retry are checked before start: neither contains a bare
  // "start" word, but the order makes the intent obvious to a reader.
  if (/\brestart\b|\bstart over\b|\bre-?run\b/.test(text)) {
    return { type: 'restart_stop', text: rawText };
  }
  if (/\bretry\b|\btry (?:it|that|again)\b|\battempt again\b/.test(text)) {
    return { type: 'retry_stop', text: rawText };
  }
  if (/\bdelete\b.*\b(?:stop|delivery|drop)\b|\bremove\b.*\b(?:stop|delivery|drop)\b|\bcancel this (?:stop|delivery)\b/.test(text)) {
    return { type: 'delete_stop', text: rawText };
  }
  if (/\bstart\b.*\b(?:stop|delivery|drop|route)\b|\bbegin\b.*\b(?:stop|delivery|route)\b|\bstart driving\b|\blet'?s go\b/.test(text)) {
    return { type: 'start_stop', text: rawText };
  }

  // ── Stop actions (with voice confirmation) ──────────────
  // "complete this stop", "mark the stop failed", "return this delivery" —
  // the hook then asks "say yes to confirm" before executing anything.
  if (/\b(?:complete|completed|finish(?:ed)?|done)\b.*\b(?:stop|delivery|drop)\b/.test(text)
    || /\b(?:stop|delivery|drop)\b.*\b(?:complete|completed|finished)\b/.test(text)
    || /\bmark\b.*\bcomplete\b/.test(text)) {
    return { type: 'complete_stop', text: rawText };
  }
  if (/\b(?:fail|failed|failing)\b.*\b(?:stop|delivery|drop)\b/.test(text)
    || /\b(?:stop|delivery|drop)\b.*\bfail(?:ed|ed)?\b/.test(text)
    || /\bmark\b.*\bfail/.test(text)) {
    return { type: 'fail_stop', text: rawText };
  }
  if (/\breturn\b.*\b(?:stop|delivery|drop|package)\b/.test(text)
    || /\b(?:stop|delivery|package)\b.*\breturn(?:ed|ing)?\b/.test(text)
    || /\bmark\b.*\breturn/.test(text)) {
    return { type: 'return_stop', text: rawText };
  }

  // ── Route optimization intent ───────────────────────
  // "optimize my route", "re-optimize", "replan the route", "recalculate my
  // route", "reorder my stops" — all map to the same silent re-route pass the
  // dashboard's FAB uses (source: silent_reoptimize via triggerReoptimizeRoute).
  if (/\b(?:re-?)?optimi[sz]e\b|\breplan\b|\brecalculat(?:e|ing)\b|\bre-?order\b.*\b(?:stops?|route)\b/.test(text)) {
    return { type: 'optimize_route', text: rawText };
  }

  // ── Call intents ──────────────────────────────────────────────
  // Any sentence containing "call ..." routes to dialing. "call the
  // store" (or bare "call") = current pickup store; anything else is
  // treated as a name to resolve against stores + people.
  // "phone" as a verb only counts at the start ("phone the store") — a
  // trailing "phone number" is an info query, not a dial request.
  const callMatch = text.match(/^phone\s+(?:the|my|our|a)\s+(.+)$/) || text.match(/\b(?:dial|ring)\s+(.+)$/) || text.match(/\bcall\s+(.+)$/);
  if (/\b(call|dial|ring)\b/.test(text) || /^phone\s+(?:the|my|our|a)\s/.test(text)) {
    let target = callMatch ? callMatch[1].trim() : '';
    target = target.replace(/^(the|my|our)\s+/, '').trim();
    if (!target || STORE_WORDS.test(target)) {
      return { type: 'call_store', text: rawText };
    }
    return { type: 'call_name', name: target, text: rawText };
  }

  // ── Stop info intents ─────────────────────────────────────────
  if (/\bnotes?\b|\binstructions?\b|\bcomments?\b/.test(text)) {
    return { type: 'info', field: 'notes', text: rawText };
  }
  if (/\baddress\b|\bwhere\b|\blocated?\b/.test(text)) {
    return { type: 'info', field: 'address', text: rawText };
  }
  if (/\bphone\b|\bphone number\b|\bnumber\b/.test(text)) {
    return { type: 'info', field: 'phone', text: rawText };
  }
  if (/\bname\b|\bwho\b/.test(text)) {
    return { type: 'info', field: 'name', text: rawText };
  }
  if (/\bdetails?\b|\bsummary\b|\binfo\b|\bstop\b/.test(text)) {
    return { type: 'info', field: 'all', text: rawText };
  }

  return { type: 'unknown', text: rawText };
};

/**
 * Fuzzy-score how well a candidate name matches a spoken query.
 * Returns a positive score or 0 (no match).
 * Handles partial names ("call anna", "call southpoint") and
 * first/last word swaps.
 */
export const scoreNameMatch = (candidateName, query) => {
  const name = normalize(candidateName);
  const q = normalize(query);
  if (!name || !q) return 0;

  if (name === q) return 100;
  if (name.startsWith(q) || name.endsWith(q)) return 85;
  if (name.includes(q)) return 80;

  const nameWords = name.split(' ').filter(Boolean);
  const qWords = q.split(' ').filter(Boolean);
  let score = 0;
  for (const qw of qWords) {
    for (const nw of nameWords) {
      if (nw === qw) score += 45;
      else if (nw.startsWith(qw) || qw.startsWith(nw)) score += 35;
    }
  }
  return score;
};

/**
 * Resolve a spoken name against stores and people.
 * @param {string} query spoken target, e.g. "anna" or "southpoint"
 * @param {Array} stores Store records ({name, phone})
 * @param {Array} people AppUser records ({user_name, phone, ...})
 * @returns {{kind:'store'|'person', record, score, ambiguousWith?}}
 */
export const resolveCallTarget = (query, stores = [], people = []) => {
  const candidates = [];
  for (const s of stores) {
    if (!s?.name || !s?.phone) continue;
    const score = scoreNameMatch(s.name, query);
    if (score > 0) candidates.push({ kind: 'store', record: s, score });
  }
  for (const p of people) {
    if (!p?.user_name || !p?.phone) continue;
    const score = scoreNameMatch(p.user_name, query);
    if (score > 0) candidates.push({ kind: 'person', record: p, score });
  }
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => b.score - a.score);
  const top = candidates[0];
  const runnerUp = candidates[1];

  // Too close to call between two different contacts — ask the driver
  // to be more specific instead of risking dialing the wrong person.
  if (runnerUp && top.score - runnerUp.score < 10 && runnerUp.score >= 35) {
    return { ...top, ambiguousWith: runnerUp };
  }
  if (top.score < 30) return null;
  return top;
};
