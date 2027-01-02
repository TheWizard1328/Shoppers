// ── Build counter + change log (owner request Oct 30 2026) ───────────────────
//
// OWNER REQUEST: "I would like there to be a way to see how many builds ahead I
// am from the last published live version. Maybe a (+3) next to the version
// number on the sidebar" + "keep a log of the changes made… grouped… to display
// version changes since last update."
//
// BUILD_NUMBER is a MONOTONIC counter that has nothing to do with WEB_VERSION.
// WEB_VERSION rotates back to 0 after every successful APK build, so it can
// never answer "how many pushes since the last publish". This counter only ever
// goes up, one per web-affecting push, which is why it stays correct across APK
// bumps and web resets:
//
//   buildsAhead = BUILD_NUMBER - baselineBuild
//
// baselineBuild is stamped when a PUBLISH is detected (owner device, live
// domain, i.e. the running bundle is no longer ahead of what is live). See
// changeLogState.jsx.
//
// CHANGE LOG ENTRIES — brief synopses only: what changed and in which area, and
// WHO it affects (audience). Owner-only tooling changes (issue balloon, remote
// logging, build counter itself, server-side optimizer toggle, payroll history
// host, diagnostics) are deliberately NOT logged — the owner said "we don't need
// to keep the logs that pertain to app owner only feature changes".
//
// Add one entry per shipped change, with the build number of the push that
// carried it. Keep it to one short sentence.

export const BUILD_NUMBER = 170;

/**
 * PUSH COUNT — the monotonic per-push counter (git commit count), injected by
 * Vite as __WEB_PUSH_COUNT__ and also carried in version.json.
 *
 * OWNER REPORT (Nov 5 2026 23:39): "the (+1) past live version number is wrong
 * — count 34 actual version changes in the version list since I last published.
 * There have been many WEB updates and a few APK updates too." BUILD_NUMBER only
 * moves on APK releases, so it sat still through dozens of web pushes and
 * `BUILD_NUMBER - live` could never count them. This counter moves on EVERY
 * push, so the builds-ahead badge is computed from it instead.
 */
/* global __WEB_PUSH_COUNT__ */
export const PUSH_COUNT = typeof __WEB_PUSH_COUNT__ !== 'undefined' ? Number(__WEB_PUSH_COUNT__) || 0 : 0;

// Audience keys found in entries.
//   all                  → everyone who uses the app
//   drivers              → drivers only
//   dispatchers          → dispatchers/dispatch store staff only
//   admins               → administrators / app owners only
//   drivers+dispatchers  → both sides of the delivery flow
//   dispatchers+admins   → store management + administration
export const AUDIENCE_LABELS = {
  all: 'Everyone',
  drivers: 'Drivers',
  dispatchers: 'Dispatchers',
  admins: 'Administrators',
  'drivers+dispatchers': 'Drivers & Dispatchers',
  'dispatchers+admins': 'Dispatchers & Administrators',
  'drivers+admins': 'Drivers & Administrators',
  // Owner-only changes (version counter, update log, owner tooling). This key
  // was missing, so those entries silently fell into the "Everyone" bucket.
  owner: 'App Owner',
};

// Display order for the grouped dialog (broadest first).
export const AUDIENCE_ORDER = [
  'all',
  'drivers+dispatchers',
  'dispatchers+admins',
  'drivers+admins',
  'drivers',
  'dispatchers',
  'admins',
  'owner',
];

// ── Role views (owner request Oct 31 2026) ──────────────────────────────────
// The owner needs to see, at a glance, which changes belong to Drivers,
// Dispatchers, Administrators and himself. These are the filter tabs in the
// update log; an entry with audience 'all' applies to every role, and a
// combined audience ('drivers+dispatchers') applies to each of its parts.
export const ROLE_VIEWS = [
  { key: 'all', label: 'All' },
  { key: 'drivers', label: 'Drivers' },
  { key: 'dispatchers', label: 'Dispatch' },
  { key: 'admins', label: 'Admins' },
  { key: 'owner', label: 'Owner' },
];

export const audienceAppliesToRole = (audience, role) => {
  const aud = String(audience || 'all');
  if (!role || role === 'all') return true;
  if (aud === 'all' || aud === role) return true;
  return aud.split('+').includes(role);
};

/** Entries (newest first) that affect the given role view. */
export const entriesForRole = (entries = [], role = 'all') => entries
  .filter((entry) => audienceAppliesToRole(entry.audience, role))
  .slice()
  .sort((a, b) => Number(b.build) - Number(a.build));

export const CHANGE_LOG = [
  // ── Oct 30 2026 ────────────────────────────────────────────────────────────
  { build: 3, area: 'Dashboard', audience: 'all', summary: 'Time On Duty now stops counting while a driver is on break and resumes on return.' },
  { build: 4, area: 'Dashboard', audience: 'all', summary: 'Duty status now re-reads from the server on every change so devices agree.' },
  { build: 5, area: 'Map', audience: 'all', summary: 'Overlapping stop, store and cycling markers fan out into a petal layout when zoomed in.' },
  { build: 6, area: 'Map', audience: 'all', summary: 'Marker fan-out triggers at zoom 15 on phones and zoom 16 on tablets and PCs.' },
  { build: 7, area: 'Stops', audience: 'drivers', summary: 'Update GPS is available on every unfinished pickup and inter-store stop.' },
  { build: 8, area: 'Route', audience: 'drivers', summary: 'Returning from a break restores the next delivery flag, no Start press needed.' },
  { build: 9, area: 'Time On Duty', audience: 'all', summary: 'Duty records broadcast to every device so phone and tablet show the same total.' },
  { build: 10, area: 'Time On Duty', audience: 'all', summary: 'Time On Duty rechecks every 15 seconds and only redraws when the minute changes.' },
  { build: 11, area: 'Payroll', audience: 'admins', summary: 'Edit Activity Segments saves offline first, then syncs and updates other devices.' },
  { build: 13, area: 'Route Optimization', audience: 'drivers+dispatchers', summary: 'The Fastest, Shortest or Best route preference now changes the stop order, not just the map lines.' },
  { build: 15, area: 'Route', audience: 'drivers', summary: 'A route can no longer lose its next delivery flag, including after switching to another driver and back; the next stop is restored automatically.' },
  { build: 18, area: 'Version', audience: 'all', summary: 'Version numbers now start with 2 on the new domain, including preview. The old domain keeps counting as 1.' },
  { build: 19, area: 'Map', audience: 'all', summary: 'Clustered pending markers now fan out in a line to their own pins instead of leaving the lines floating away from them.' },
  { build: 20, area: 'Map', audience: 'all', summary: 'Tapping a fanned-out pending marker opens the patient history panel again, just like a single pending marker.' },
  { build: 21, area: 'Driver Overview', audience: 'admins', summary: 'Inactive driver cards now sit in their own section under the active drivers, with a count and a collapse toggle.' },
  { build: 22, area: 'Driver Overview', audience: 'admins', summary: 'Every driver card shows a Start Date; inactive cards also show the date of their last delivery.' },
  { build: 23, area: 'Driver Overview', audience: 'admins', summary: 'Driver cards show how long they have been driving (years, months, weeks, days) under the Start Date, and your own start date is set to Feb 21, 2023.' },
  { build: 24, area: 'Route Management', audience: 'all', summary: 'The "km from store" badge in Stop Details now shows the real road distance instead of the straight-line distance.' },
  { build: 25, area: 'Payroll', audience: 'all', summary: 'Hitting Refresh on a pay period now updates its stored payroll totals even when the period is already confirmed or finalized.' },
  { build: 26, area: 'Payroll', audience: 'admins', summary: 'A driver card now shows "Paid over Net" (or "Underpaid") when the amount paid no longer matches the recalculated net, and the Extra KM by Store table counts a blank km override the same way the payroll card does.' },
  { build: 27, area: 'Payroll', audience: 'admins', summary: 'Payroll now reads each delivery\'s Km Override from the device, so the paid extra km always matches what the dashboard shows.' },
  { build: 28, area: 'Payroll', audience: 'admins', summary: 'The payroll Refresh button now re-checks every month of the pay cycle you are viewing, finalized or not.' },
  { build: 29, area: 'Payroll', audience: 'admins', summary: 'The refresh spinner on the by-store table now actually reloads the payroll data for the cycle you are viewing, and the table and driver cards always read the same numbers.' },
  { build: 30, area: 'Payroll', audience: 'admins', summary: 'Payroll refresh is now authoritative: it re-reads the selected cycle from the server and can no longer be overwritten by older cached data.' },
  { build: 31, area: 'Payroll', audience: 'admins', summary: 'The by-store refresh now only reloads payroll (no app-wide refresh storm), and paid km comes straight from the delivery records.' },
  { build: 32, area: 'Payroll', audience: 'admins', summary: 'On each driver card the Paid row now sits directly under Net, with the Paid over / Underpaid gap beneath it.' },
  { build: 33, area: 'Payroll', audience: 'admins', summary: 'The Paid over / Underpaid line only appears once an amount has been entered in the Paid field.' },
  { build: 34, area: 'Payroll', audience: 'admins', summary: 'Deliveries no longer copy the patient\'s km into their Km Override, so paid extra km always follows the patient record.' },
  { build: 35, area: 'Payroll', audience: 'admins', summary: 'Extra km is now the larger of a stop\'s Km Override and its patient km from store, fixing day and store totals that were paid too low.' },
  { build: 36, area: 'Payroll', audience: 'admins', summary: 'The payroll spinner now rebuilds the whole selected period from the stop records (deliveries, extra km, oversized, after hours, no charge, failed and returns).' },
  { build: 37, area: 'Payroll', audience: 'admins', summary: 'The payroll spinner now rebuilds the period from the stops and patients saved on this device, so km you just corrected shows up immediately.' },
  { build: 38, area: 'Payroll', audience: 'admins', summary: 'Km Overrides that only repeat the patient km are cleared automatically on refresh, and nothing auto-fills them any more.' },
  { build: 39, area: 'Deliveries', audience: 'all', summary: 'Patient search in the add-to-route form now falls back to every patient when the store-scoped list has no match, instead of showing an empty list.' },
  { build: 40, area: 'Deliveries', audience: 'all', summary: 'Patient search now asks the server for the store (then all active patients) when nothing matches locally, so a store you are not cached for still finds its patients.' },
  { build: 40, area: 'Square', audience: 'all', summary: 'Charged to Card now counts only the current uncollected COD (yesterday, today and future stops) instead of stacking every day since the last true-up.' },
  { build: 40, area: 'App', audience: 'all', summary: 'The published version id is now keyed to the build and web version numbers, so publishing always changes the version every device reports.' },
  { build: 41, area: 'Patients', audience: 'all', summary: 'Device now keeps every store\'s patients resident (refreshed daily) and a store/city change never deletes patient records any more, so occasional weekend stores stay searchable.' },
  { build: 42, area: 'Patients', audience: 'all', summary: 'The patient address search now shows one row per address (duplicates grouped, with a +N badge) and lists Google addresses below it, restricted to 50 km around the assigned store.' },
  { build: 43, area: 'App', audience: 'owner', summary: 'Builds-ahead counter now compares against the live deployment\'s own build number instead of a baseline that only existed once someone opened the live site, so it shows the real number of unpublished builds.' },
  { build: 44, area: 'App', audience: 'owner', summary: 'Removed the duplicate (Prev) tag next to the version at the top of the sidebar; it still shows in the user badge at the bottom.' },
  { build: 45, area: 'App', audience: 'owner', summary: 'Tap the version line at the top of the sidebar to open the update log any time, including on preview, so you can confirm a publish landed before non-owners see it.' },
  { build: 46, area: 'Update Log', audience: 'owner', summary: 'The update log now has role tabs - Everyone, Drivers, Dispatchers, Admins and App owner - each showing only the changes that affect that role, with a role tag on every entry.' },
  { build: 47, area: 'Update Log', audience: 'owner', summary: 'Every update-log entry now has clickable Owner / Drivers / Dispatchers / Admins / Everyone badges so you can correct who a change is for; the correction is saved app-wide and survives the next build.' },
  { build: 48, area: 'Update Log', audience: 'owner', summary: 'The role badges and tabs are now flat, shorter text labels instead of filled pill buttons; the selected one is green and underlined.' },
  { build: 49, area: 'Card Balances', audience: 'admins', summary: 'The card balance estimate is back down to the real number: uncollected CODs from before yesterday are hidden from the Charged to Card list again, but they still hold their deduction off the card until they are collected or trued up.' },
  { build: 50, area: 'Route Optimization', audience: 'admins', summary: 'Regenerated polylines no longer flash and revert: the manual optimize and regenerate runs now wait for the server save to finish before syncing, so the new lines stay on screen.' },
  { build: 51, area: 'Card Balances', audience: 'admins', summary: 'CODs charged to card now shows only the charges listed on the page (yesterday onward), so the figure matches the rows and stopped reading as a huge negative. The card balance still subtracts every charge since the last True-Up.' },
  { build: 52, area: 'Card Balances', audience: 'admins', summary: 'CODs charged to card is now the exact total of the rows wearing a Card Spend pill on that store card. Not Tapped rows are left out, and the card balance math is unchanged.' },
  { build: 53, area: 'Card Balances', audience: 'admins', summary: 'A COD marked Not Tapped that is then charged to the card no longer stays exempt: the later charge overrides the mark, so the balance stops reading one COD high.' },
  { build: 54, area: 'Theme', audience: 'owner', summary: 'Dark-mode colours now ship in the stylesheet instead of an injected style tag, fixing the white sidebar and cards that only appeared in the Base44 editor. Live, preview, PWA and APK are unchanged.' },
  { build: 55, area: 'Theme', audience: 'all', summary: 'Dark styling now follows the app theme only, never the computers own dark setting, so a light app on a dark PC no longer shows stray dark bars, badges and cards.' },
  { build: 56, area: 'Sidebar', audience: 'owner', summary: 'The version number is plain text again and the update log lives on its own Change Logs link under it.' },
  { build: 57, area: 'Theme', audience: 'all', summary: 'A refresh can no longer come up part dark on a dark computer: the app starts from the theme you last saved instead of guessing from the system first. The Change Logs link also sits tighter under the version number.' },
  { build: 58, area: 'Patients', audience: 'dispatchers+admins', summary: 'Edited patient distances now save and stay: opening the edit form no longer wipes the stored distance and replaces it with a fresh lookup, and the stop panel only re-heals a distance that is still the straight-line value.' },
  { build: 130, area: 'Square Balances', audience: 'admins', summary: 'Fees by Day months start at January 2026, and the card checkboxes colour the store name green or red instead of saying Active/Inactive.' },
  { build: 134, area: 'Route Optimization', audience: 'drivers+dispatchers', summary: 'A re-optimization no longer buys the polylines twice: one cycling route now costs two Google calls (drive plus loop) instead of four.' },
  { build: 134, area: 'Route Optimization', audience: 'drivers+dispatchers', summary: 'A stop whose time window opens later can no longer be sequenced in front of one whose window closes earlier, so the Londonderry pickup stops jumping ahead of Beverly and causing the backtrack.' },
  { build: 135, area: 'Card Balances', audience: 'admins', summary: 'Switching a COD from Not Tapped to Card Spend now keeps that item in the collected list for the rest of the day and takes its amount off the card balance, instead of the row vanishing with no deduction.' },
  { build: 136, area: 'Card Balances', audience: 'admins', summary: 'Fixed the real cause of the vanishing row: the Collected list only looked up Not Tapped marks, so flipping one to Card Spend stopped the delivery being fetched at all and it fell off the card. A row switched to Card Spend today now stays in Collected until the 05:00 rollover.' },
  { build: 137, area: 'Card Balances', audience: 'admins', summary: 'Marking an old Not Tapped COD as Card Spend now takes its amount off the card balance even when the COD is older than the last true-up, because a Not Tapped tag means it was never deducted in the first place.' },
  { build: 138, area: 'Card Balances', audience: 'admins', summary: 'A COD switched to Card Spend now really does stay in Collected until the 05:00 rollover: the row was being built and then discarded as stale because it carried a past collection date.' },
  { build: 139, area: 'Card Balances', audience: 'admins', summary: 'Toggling Card Spend on an older COD now moves the card balance again: the marks were being read from a stale duplicate settings row, so no old COD ever got back into the deduction pool and the pill changed while the balance sat still.' },
  { build: 140, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'Opening the Add Pickup tab now pre-ticks that driver default pickups for the chosen date, skipping any pickup already on their route that day, instead of only doing it when the driver is picked by hand.' },
  { build: 141, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'With a single driver selected, projections now include that driver own stores instead of only the stores where they are the scheduled default, so the No delivery in 2 rotations group is reachable for a driver too.' },
  { build: 142, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'Switching the driver with the Add Pickup tab open now clears the previous driver ticks and leaves only the new driver missing pickups, instead of stacking both drivers stores in the selection.' },
  { build: 143, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'The Add Pickup tab only ticks a store when it actually has patients waiting that day, so a driver default store with an empty day no longer gets added.' },
  { build: 144, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'Fixed the empty Add Pickup tab: the store-has-work check is skipped when the form cannot see that day, and a store with its own pickup stop on the day counts as having work.' },
  { build: 145, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'The Add Pickup tab can no longer come up blank: when the has-work trim would leave nothing it falls back to the driver defaults. The selected stores are now also listed under the filter, four to a row, name plus abbreviation, separated by dots.' },
  { build: 146, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'The Add Pickup tab now reads the day straight from the local mirror before ticking, so a store with no patients that day (My Store) is never ticked, and a default pickup row no longer counts as work. The filter reads "N Stores selected" and the names sit underneath in four even columns, only when more than one store is ticked.' },
  { build: 147, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'The store names under the pickup filter now carry their AM or PM slot, so a store ticked for both slots shows once per slot, while the filter still counts stores.' },
  { build: 148, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'The Add Pickup tab ticks all of a driver missing default stores again and stops fighting manual picks. A store is skipped only when it has no patients at all (My Store), not when it has no deliveries that day, and the fill no longer re-runs and replaces the selection while you tick stores by hand.' },
  { build: 149, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'Picking a driver whose default stores are all already on their route now empties the pickup filter so other stores can be added by hand.' },
  { build: 149, area: 'Stores', audience: 'admins+dispatchers', summary: 'The Stores page no longer carries its own company filter: the store cards follow the sidebar company pick, or the signed-in user company assignment. A user assigned to more than one company now gets that sidebar pick too, listing All Companies and only their own companies.' },
  { build: 150, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'The Add Pickup store filter follows company scope: a user assigned to one company only sees that company stores, and the App Owner assigned to both sees both.' },
  { build: 151, area: 'Add to Route', audience: 'drivers', summary: 'A driver-only user can only assign pickups to themselves: the pickup driver field is pinned to them and offers no other driver.' },
  { build: 152, area: 'Add to Route', audience: 'dispatchers', summary: 'The Add Pickup tab is hidden for dispatchers and store owners, since adding a delivery already adds the pickup it needs. Drivers, admins and the app owner keep the tab.' },
  { build: 153, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'On the InterStores tab a dispatcher store fills the To side for a Pickup and the From side for a Drop Off, clearing the opposite side. On wider screens the form widens with Status, Delivery Options and Transfer Notes beside the From and To panels, and the pickup to destination summary sits on the same row as the Pickup / Drop Off selector on every device.' },
  { build: 154, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'On the wide InterStores form the From and To store lists fill the remaining height of their column instead of stopping at 220px, and the Transfer Notes box takes the height left under the cards so both columns end level.' },
  { build: 155, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'The InterStores est distance is now per store pair instead of repeating the first result, the Pickup / Drop Off row keeps one height whether or not the distance and Route Set badge show, and From and To sit together in one container panel like Status and Delivery Options.' },
  { build: 156, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'InterStores store-card distances are now crow flies from the driver picked on the tab (live GPS, else their home base) and re-measure when the driver changes, and the selected From and To cards use a bolder green and blue with a matching ring.' },
  { build: 157, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'On narrow phones the InterStores Pickup / Drop Off selector and the pickup to destination bar go back to two centered rows; wide screens keep them on one row.' },
  { build: 158, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'On phones the pinned Transfer Date / Driver row on the Add to Route form now sits flush at the top, so the form no longer scrolls into view in a gap above it.' },
  { build: 159, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'On phones the InterStore From and To search fields now scroll fully clear of the pinned Transfer Date / Driver row when tapped, and stay visible while the keyboard opens.' },
  { build: 160, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'InterStore store cards drop the store number and distance together onto the row under the store name when they do not fit on one row, and the Clear button now empties the From and To store-filter searches.' },
  { build: 161, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'The green map badge on the InterStore tab opens a map of the chosen From and To stores in green and blue, plus the selected driver when they are on duty.' },
  { build: 162, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'InterStore map pins now read P (pickup, green) and D (drop off, blue) and the map centres in the space right of the sidebar. On phones the From / To panel scrolls up under the pinned Transfer Date row when its search opens, and the Add Pickup tab keeps retrying its default-store ticks until the schedule data has loaded.' },
  { build: 163, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'The store names under the Add Pickup filter now print in each store\'s own colour, sorted by pickup time (all AM stores, then PM), with the AM / PM tag colour coded and the store abbreviations removed.' },
  { build: 164, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'On phones the InterStore form scrolls a little further when a From / To search opens, so the search field sits right under the Transfer Date / Driver / Travel Mode row and the From: / To: titles slide behind it.' },
  { build: 165, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'The store names under the Add Pickup filter are now left aligned in their four columns, and a long store name is shortened with an ellipsis so its [AM] / [PM] label always shows in full.' },
  { build: 166, area: 'App icon', audience: 'everyone', summary: 'One app icon everywhere: the transparent globe and green cross mark replaces the black Android launcher icon, the grey test-build icon and the old tab favicon, and notifications use the same bundled icon.' },
  { build: 167, area: 'Add to Route', audience: 'dispatchers+admins', summary: 'The store names under the Add Pickup filter are now in real pickup-time order for the selected day instead of alphabetical, so Kingsway (9:15 AM) comes before Bonnie Doon (11:00 AM), and Sherwood Pk Mall (12:00) before Lakeland Ridge (12:30).' },
  { build: 168, area: 'Offline first', audience: 'everyone', summary: 'Reads are answered from the offline database first: a reload no longer re-reads settings, stores, deliveries or patients from the server, and the websocket plus background syncs keep those local answers current. Boot no longer burns the read budget, so the rate limit errors on load stop.' },
  { build: 169, area: 'Build pipeline', audience: 'everyone', summary: 'An SDK patch from Base44 no longer fires a full Android build: a package bump only rebuilds the APK when a Capacitor dependency actually moved, so opening the editor stops producing a new APK and resetting the version number.' },
  { build: 170, area: 'Settings panels', audience: 'everyone', summary: 'On phones the Update Android App panel (and other short Settings panels) now fit their content instead of stretching full screen; taller panels still fill the space between the header and bottom bar and scroll inside it.' },
  { build: 170, area: 'Payroll', audience: 'admins', summary: 'An app fee estimate on a finished pay cycle is gone, and the month it scales across now comes from the pay period instead of today, so a December cycle viewed in January no longer shows a wildly inflated projection.' },
  { build: 170, area: 'Payroll', audience: 'admins', summary: 'The Payroll Summary PDF lists only real pay cycles, and a payroll refresh or confirm can no longer overwrite a finished cycle with a smaller set of deliveries.' },
  { build: 170, area: 'Payroll', audience: 'admins', summary: 'The Payroll Summary PDF now prints the same Net as the payroll card: a Bonus row appears when the period has one and the lines add up to the Net, instead of the bonus being left out of the total.' },
  { build: 170, area: 'Square balances', audience: 'admins', summary: 'The shadow Square page now shows the balances Square itself reports - card, loans and folders per location - with the time they were read, above the app\'s own calculation.' },
  { build: 170, area: 'Square balances', audience: 'admins', summary: 'The shadow page now trues each card, loan and the folder straight to Square\'s own figures, and keeps a snapshot of the items inside each store card for the last 7 days, no earlier than Jan 1 2027.' },
  { build: 170, area: 'Square balances', audience: 'admins', summary: 'Each card\'s saved snapshot can now hold Square\'s own Activity lines - card spends, sales and transfers with the balance after each one - and the shadow page lists them per card.' },
  { build: 170, area: 'Square balances', audience: 'admins', summary: 'The app now reads Square when a COD is entered as pending or in transit, three minutes after a COD finishes, when the shadow page loads or Refresh Square is pressed, and every five minutes as a backup, so a swipe is confirmed and a late card collection is caught.' },
  { build: 170, area: 'Square balances', audience: 'admins', summary: 'A refund row now stays on the card that processes the refund instead of flickering onto the charged card, and a logged pending swipe no longer blinks off the card while its read lands.' },
  { build: 170, area: 'Square balances', audience: 'admins', summary: 'The shadow page now shows how long ago the cards were trued to Square, and says that a card-to-card transfer only appears once Square\'s dashboard is read, since Square\'s payments cannot carry a transfer.' },
  { build: 170, area: 'Square balances', audience: 'admins', summary: 'A card-to-card transfer that Square itself proves now shows in the Card Transfers list and on both cards it touched, and the redundant note above the cards is gone since the estimates line already carries the time.' },
  { build: 170, area: 'Square balances', audience: 'admins', summary: 'A transfer you log in the Card Transfers panel and the same transfer Square proves now count as one, so the money never shows twice in the list or on the cards.' },
  { build: 170, area: 'Square balances', audience: 'admins', summary: 'A transfer Square detects now looks exactly like one logged by hand, with the same Transfer pill and an in and out row on the two cards, and the five-minute Square backup read runs only on THE-DESKTOP(Editor), with the PWA desktop standing in while the editor is silent.' },
  { build: 170, area: 'Square balances', audience: 'admins', summary: 'The shadow page now stamps the last time Square was read and keeps that time current while the page is open, and the version number rolls from 999 to 2.114.000 without needing an app store or APK update.' },
  { build: 170, area: 'Square balances', audience: 'admins', summary: 'On the shadow page each card item now shows the time Square recorded it, instead of the time the app saved it, so the two pages can be compared line for line against the Square dashboard.' },
  { build: 133, area: 'Map Compass', audience: 'drivers', summary: 'The north needle now follows the GPS direction of travel whenever the vehicle or driver is moving, so a magnetic mount or magnets in a phone case can no longer drag it off north.' },
  { build: 133, area: 'Map Compass', audience: 'drivers', summary: 'The compass learns its correction from the real course even when the phone does not report a speed or heading, so it stops pointing north while the driver travels another way.' },
  { build: 133, area: 'Map Compass', audience: 'drivers', summary: 'Holding the compass for a moment clears its stored calibration, for a phone that has been sitting on a magnet.' },
  { build: 132, area: 'Add To Route', audience: 'drivers+dispatchers', summary: 'The two Text badges are back on the compact/mobile Add To Route form, beside Prim. Phone and Alt. Phone, so SMS can be switched on or off per number.' },
  { build: 131, area: 'Square Balances', audience: 'admins', summary: 'Fees by Month legend and bars now follow the same order as the store checkboxes instead of the order the boxes were ticked.' },
  { build: 131, area: 'Square Balances', audience: 'admins', summary: 'Fees by Day/Month opens above the mobile header and bottom nav and fills more of a phone screen.' },
  { build: 131, area: 'Dashboard', audience: 'drivers', summary: 'The automatic break prompt can be answered while another panel is open; its Yes and No buttons were unclickable behind an open dialog.' },
  { build: 129, area: 'Square Balances', audience: 'admins', summary: 'Fees dialogs: card choices in 3 even columns with green Active / red Inactive labels, summary cards span the full row, Sharuks Card removed.' },
  { build: 128, area: 'Square Balances', audience: 'admins', summary: 'Fees by Day offers 24 months, and deactivated Square locations appear in the Fees dialogs so their history can be pulled.' },
  { build: 127, area: 'Square Balances', audience: 'admins', summary: 'A True-Up save only moves the fields you typed; every other card keeps the exact number the dialog showed it.' },
  { build: 127, area: 'Square Balances', audience: 'admins', summary: 'Fees by Day can now open any month of the year instead of only the last eight months.' },
  { build: 126, area: 'Square Balances', audience: 'admins', summary: 'Card Transfers (since true-up) is now visible to the App Owner only.' },
  { build: 125, area: 'Square Balances', audience: 'admins', summary: 'Uncollected By Driver cards now really follow the driver sort order; they were falling back to alphabetical.' },
  { build: 124, area: 'Square Balances', audience: 'admins', summary: 'Uncollected By Driver cards now use the same width band as the store cards, wrapping and centring the same way.' },
  { build: 123, area: 'Square Balances', audience: 'admins', summary: 'Fixed a crash on the balances page after the Payment discrepancies section was removed.' },
  { build: 122, area: 'Square Balances', audience: 'admins', summary: 'The Payment discrepancies section is gone. In its place, above the badge guide, Uncollected By Driver shows one card per driver with every open COD, in driver order.' },
  { build: 122, area: 'Square Balances', audience: 'admins', summary: 'Collection type badges no longer flicker between payment types when the balances page refreshes in the background.' },
  { build: 121, area: 'Driver Activity', audience: 'admins', summary: 'Activity segment reasons now name the stop (store pickup, patient, cycling marker or inter-store stop) instead of printing its id.' },
  { build: 120, area: 'Square Balances', audience: 'owner', summary: 'A Logged swipe a delivery matched now stays on the card until the day ends, marked Matched, with the delivery patient name and store badge.' },
  { build: 119, area: 'Square Balances', audience: 'owner', summary: 'A Pending Swipe you log now clears itself the moment an exact COD delivery with the same amount arrives on that card, instead of double deducting.' },
  { build: 117, area: 'Device setup', audience: 'owner', summary: 'Returning stations no longer get the first-time device chooser every morning. A device already linked to the account is re-linked automatically on login.' },
  { build: 101, area: 'COD Briefing', audience: 'owner', summary: 'The briefing balances now reuse the Square Balances page math, so the estimate stops reading hundreds of dollars too high. Store lines read Store: $ 53.90 Loan $ 2732.17.' },
  { build: 98, area: 'Projections', audience: 'dispatchers', summary: 'Deleting a projected patient from the staged or pending list puts them straight back in the projections. Map balloons now label the amount COD:.' },
  { build: 97, area: 'Map', audience: 'all', summary: 'Map balloons show COD amounts: right aligned beside the store name on a single stop, between the patient name and the time on a cluster, and clusters also show the location address beside the store name.' },
  { build: 96, area: 'Projections', audience: 'dispatchers', summary: 'A projection more than 2 days overdue now returns only in its cycle window (cycle weekday plus 2 days), weekly, until it is delivered.' },
  { build: 95, area: 'Route writing', audience: 'dispatchers', summary: 'A transferred stop now arrives on the other device as one update instead of a run of three to five.' },
  { build: 94, area: 'Route writing', audience: 'dispatchers', summary: 'A stop that is already in transit is no longer forced behind its store pickup, so a transferred stop keeps the first slot its 9am start gives it.' },
  { build: 93, area: 'Route writing', audience: 'dispatchers', summary: 'A transferred stop clears the old Next Delivery flag on its new route first, then the optimizer re-numbers the route and hands the flag to the new first stop.' },
  { build: 92, area: 'Route writing', audience: 'dispatchers', summary: 'A transferred stop is sequenced on its new route from local data the moment it lands, so it no longer sits last with a blank leg until a refresh.' },
  { build: 91, area: 'Route writing', audience: 'dispatchers', summary: 'A stop moved to another day or driver now re-optimizes that route for real: it comes back sequenced with its own leg and TR#, instead of sitting last with the old polyline.' },
  { build: 90, area: 'Square balances', audience: 'dispatchers', summary: 'Collected CODs can be tapped back to Not Tapped again, those rows stay listed under Collected Today, and Payment discrepancies starts collapsed.' },
  { build: 89, area: 'Route writing', audience: 'dispatchers', summary: 'Bulk editing stops to another date or driver now places each moved stop the same way a single transfer does: store pickup link, start time, cleared end time and the transfer note.' },
  { build: 88, area: 'Driver reassignment', audience: 'drivers', summary: 'A stop moved to another driver or date disappears for the original driver straight away, instead of lingering until the next refresh.' },
  { build: 87, area: 'Route writing', audience: 'dispatchers', summary: 'Moving a stop to another date or driver now clears its polyline, the predecessor it was drawn from, the PolylineUpdated flag and the leg distance stamps, along with the deviation points.' },
  { build: 86, area: 'Patient portal', audience: 'patients', summary: 'Map framing tightened: with the sidebar showing, the top padding now matches the bottom, and with the card showing the top padding drops another 20.' },
  { build: 85, area: 'Patient portal', audience: 'patients', summary: 'Sidebar panel sits flush at the top again and no longer runs under the device navigation bar, and it now layers above the tracking badge and the Exit Patient View button.' },
  { build: 84, area: 'Patient portal', audience: 'patients', summary: 'The patient map now shows the same centre crosshair as the main map, and the sidebar stops at the device navigation bar instead of slipping behind it.' },
  { build: 83, area: 'Patient portal', audience: 'patients', summary: 'When the sidebar is showing (desktop, or the drawer open on a phone) the map top padding no longer counts the floating today card, so the markers use the full height.' },
  { build: 82, area: 'Patient portal', audience: 'patients', summary: 'Map side padding cut from 50 to 20, so the driver and patient markers use more of the map width.' },
  { build: 81, area: 'Patient portal', audience: 'patients', summary: 'Map framing nudged: 40 less padding at the bottom and 40 more at the top, so the driver and patient sit a little lower in view.' },
  { build: 80, area: 'Patient portal', audience: 'patients', summary: 'Map is full height again with today\'s card floating over it. The auto-fit now keeps the markers clear of the card at the top and the tracking badge at the bottom, and the whole route line is green.' },
  { build: 79, area: 'Patient portal', audience: 'patients', summary: 'The map now reserves top padding for today\'s floating card, so the card sits above the map instead of on top of it. Expanding it leaves the map in place.' },
  { build: 78, area: 'Patient portal', audience: 'patients', summary: 'Expanding today\'s floating card now grows the card and its container instead of squeezing the details into a fixed-height box.' },
  { build: 77, area: 'Patient portal', audience: 'patients', summary: 'The driver tracking badge now sits at the bottom centre of the map instead of the top, so it no longer crowds the floating today card.' },
  { build: 76, area: 'Patient portal', audience: 'patients', summary: 'On a phone, today\'s delivery now floats in the top left of the map with the same expandable details as the sidebar, and disappears once that delivery date has passed.' },
  { build: 75, area: 'Patient portal', audience: 'patients', summary: 'Patients now choose who they message: the pharmacy team (one thread every dispatcher at that store shares) or a specific driver, with that driver on duty, on break or off duty shown on both the thread card and the chat.' },
  { build: 75, area: 'Messaging', audience: 'drivers', summary: 'Drivers get patient threads in Messages: only their own conversations, replying pushes to the patient phone.' },
  { build: 74, area: 'Patient portal', audience: 'patients', summary: 'Patient messages and read receipts now go through the patientPush function with service-role writes, so sending works reliably from the public portal page and the store is alerted in the same call.' },
  { build: 73, area: 'Patient portal', audience: 'patients', summary: 'Patients can now message their pharmacy from the portal and turn on notifications, so a reply or delivery alert reaches their phone without the APK.' },
  { build: 73, area: 'Messaging', audience: 'dispatchers', summary: 'New Patients tab in Messages: message any patient of your store, with unread badges and a push sent to their devices.' },
  { build: 72, area: 'Map', audience: 'everyone', summary: 'Cycling start and end pins no longer pick up a cluster count badge or cluster fan lines. They keep their own paired look and fan-out.' },
  { build: 71, area: 'Barcode scanner', audience: 'dispatchers', summary: 'The scanner window now shows only the part it actually reads, with no dark strips. Camera reads must be seen twice, short fragments are ignored, and a cut-off read can no longer sit beside the real barcode.' },
  { build: 70, area: 'Barcode scanner', audience: 'dispatchers', summary: 'The scanner window is full width again instead of a narrow strip. Same height, and the band it reads still lines up with the box on screen.' },
  { build: 69, area: 'App', audience: 'everyone', summary: 'Every phone now notices a new publish. The page itself checks the live build before the app even starts and pulls the newer one, so the update balloon shows up on the live site again.' },
  { build: 68, area: 'Barcode scanner', audience: 'dispatchers', summary: 'The scanner now only reads the middle band it shows you, so aiming at one label no longer grabs every barcode in the picture. The window is smaller, the list only shows this scan, and the buttons stay on screen.' },
  { build: 67, area: 'App', audience: 'everyone', summary: 'Devices now pick up a new build when you come back to the app. Before this, a phone could sit on old code for hours because it only updated after 10 minutes away or idle, so fixes like the time correction never reached it.' },
  { build: 66, area: 'Routes', audience: 'drivers', summary: 'Start now carries your detour points onto the new stop, so the line for your current leg still bends through the road you actually drove instead of snapping back to the straight plan.' },
  { build: 65, area: 'Dashboard', audience: 'dispatchers', summary: 'Patient-viewing alerts are now store-scoped. The map halo, the eye on the stop card and the ring on the map cycle button only appear for your own stores patients, instead of every dispatcher seeing another stores patient.' },
  { build: 64, area: 'Stops', audience: 'drivers', summary: 'Start now brings you back on duty. Tapping Start while on break or off duty flips you on, draws the leg to that stop and pins it as your next stop instead of leaving the route unmoved.' },
  { build: 63, area: 'Routes', audience: 'all', summary: 'Route optimization now reads the correct Alberta clock. It was an hour behind, so a stop with a 3:30 window looked due and jumped ahead of earlier stops. Windows, time-aware routing and ETA all use the same corrected clock.' },
  { build: 62, area: 'Times', audience: 'all', summary: 'Fixed completion times landing an hour early. Alberta stayed on UTC-6 after Nov 1, so the phone-written arrival times stayed right while the app-computed completion time drifted an hour behind. All Alberta time math now uses the permanent -6 rule from Nov 1 2026, with history before that still reading correctly.' },
  { build: 61, area: 'Routes', audience: 'all', summary: 'Stops at the same address or GPS point are now sorted by unit number, so a building is walked 210, 222, 312, 336 instead of in whatever order the router returned. Applies to the server optimizer too.' },
  { build: 60, area: 'Stops', audience: 'all', summary: 'A finished stop can no longer wear the next-delivery marker: the app now strips that flag from any completed, failed or cancelled stop before it is stored, and clears any that are already wrong when the route loads.' },
  { build: 59, area: 'Payroll', audience: 'all', summary: 'Confirming or finalizing payroll now locks the paid km for every stop over 10 km at the patient distance, so editing a patient address later can never change a payroll that was already confirmed.' },
];

/** How many pushes ahead of the last publish this build is. */
export const buildsAhead = (baselineBuild) => {
  const base = Number(baselineBuild);
  if (!Number.isFinite(base) || base <= 0) return BUILD_NUMBER;
  return Math.max(0, BUILD_NUMBER - base);
};

/** Entries shipped after the given publish baseline. */
export const entriesSince = (baselineBuild) => {
  const base = Number(baselineBuild);
  const from = Number.isFinite(base) ? base : 0;
  return CHANGE_LOG.filter((entry) => Number(entry.build) > from);
};

/**
 * Group entries by audience in AUDIENCE_ORDER, each group's items newest first.
 * Returns [{ audience, label, items }].
 */
export const groupEntriesByAudience = (entries = []) => {
  const buckets = new Map();
  entries.forEach((entry) => {
    const key = AUDIENCE_LABELS[entry.audience] ? entry.audience : 'all';
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(entry);
  });
  return AUDIENCE_ORDER
    .filter((audience) => buckets.has(audience))
    .map((audience) => ({
      audience,
      label: AUDIENCE_LABELS[audience],
      items: buckets.get(audience).slice().sort((a, b) => Number(b.build) - Number(a.build)),
    }));
};
