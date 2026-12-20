/**
 * Mutual exclusion between the stats card and an expanded stop card.
 *
 * OWNER RULE (Dec 20 2026): "if a stop card is expanded and the user expands the
 * stats card to stop card should contract and vice versa if the stats card is
 * expanded and a stop card gets expanded then the stats card should contract."
 *
 * Only one of the two may be open, and the one that was opened LAST wins. Kept as
 * a pure decision function so the rule can be tested without React: the caller
 * records which side just transitioned closed -> open, and applies whichever
 * collapse this returns.
 */
export const EXPANSION_OWNER_CARD = 'card';
export const EXPANSION_OWNER_STATS = 'stats';

/**
 * @param {object} args
 * @param {boolean} args.cardOpen    a stop card is expanded
 * @param {boolean} args.statsOpen   the stats card is expanded
 * @param {string|null} args.lastExpanded which side opened most recently
 * @returns {{collapseCard:boolean, collapseStats:boolean, owner:string|null}}
 */
export const resolveExpansionConflict = ({ cardOpen = false, statsOpen = false, lastExpanded = null } = {}) => {
  if (!cardOpen && !statsOpen) {
    return { collapseCard: false, collapseStats: false, owner: null };
  }
  // Only one is open: nothing to resolve, and it owns the slot.
  if (!cardOpen || !statsOpen) {
    return {
      collapseCard: false,
      collapseStats: false,
      owner: cardOpen ? EXPANSION_OWNER_CARD : EXPANSION_OWNER_STATS,
    };
  }
  // Both open (a race, or state restored from storage): the last one to open wins.
  const winner = lastExpanded === EXPANSION_OWNER_CARD ? EXPANSION_OWNER_CARD : EXPANSION_OWNER_STATS;
  return winner === EXPANSION_OWNER_CARD
    ? { collapseCard: false, collapseStats: true, owner: EXPANSION_OWNER_CARD }
    : { collapseCard: true, collapseStats: false, owner: EXPANSION_OWNER_STATS };
};
