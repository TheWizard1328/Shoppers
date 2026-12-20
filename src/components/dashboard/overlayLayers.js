/**
 * Stacking order between the stats panel and the horizontal stop cards.
 *
 * OWNER RULE (Dec 20 2026): "if we expand the stats card it's z level must make
 * sure it is above the stop cards and if we expand a stop card the stop card must
 * have a higher z index then the stats card."
 *
 * How the two boxes actually stack, measured from the code:
 *
 *  - Both are children of `[data-map-area]`, which is `relative` with no z-index
 *    and no transform, so it creates NO stacking context. Their z values compare
 *    directly with each other.
 *  - The stop cards' own `zIndex` (200 + card index) cannot escape the band: the
 *    band carries `transform` and `will-change: transform`, so it is a stacking
 *    context. The BAND's z is therefore the only lever that can lift a card above
 *    the stats panel.
 *  - The stats panel's effective layer is its wrapper (`data-stats-panel`), not
 *    the card's inner z of 20/40: that wrapper is positioned with a z-index, so it
 *    is a stacking context too.
 *
 * The two "expanded" values live in the nine free slots between the collapsed
 * band (10090) and the lowest dialog above it (10100, the route-compare backdrop),
 * so neither rule lifts these boxes over a modal. The refund pill keeps its lead
 * over the stats wrapper in both states without crossing the band.
 */

export const LAYER_STATS_PANEL = 230;
export const LAYER_STOP_CARDS = 10090;
export const LAYER_STATS_PANEL_EXPANDED = 10095;
export const LAYER_STOP_CARDS_WITH_EXPANDED_CARD = 10098;
export const LAYER_REFUND_BADGE = 240;
export const LAYER_REFUND_BADGE_EXPANDED = 10096;

/** z-index for the stats panel wrapper. Expanded lifts it over the stop cards. */
export const statsPanelLayer = ({ isExpanded = false } = {}) =>
  isExpanded ? LAYER_STATS_PANEL_EXPANDED : LAYER_STATS_PANEL;

/**
 * z-index for the stop cards band. An expanded card outranks an expanded stats
 * panel, which is the owner's stated priority when both are open.
 */
export const stopCardsLayer = ({ hasExpandedCard = false } = {}) =>
  hasExpandedCard ? LAYER_STOP_CARDS_WITH_EXPANDED_CARD : LAYER_STOP_CARDS;

/**
 * The refund pill sits just above the stats wrapper (owner decision w415) so the
 * wrapper's full-width pointer events cannot swallow its taps. It has to follow
 * the wrapper up when the stats panel expands, or the raise would bury it.
 */
export const refundBadgeLayer = ({ isExpanded = false } = {}) =>
  isExpanded ? LAYER_REFUND_BADGE_EXPANDED : LAYER_REFUND_BADGE;
