// OWNER DIRECTIVE (Dec 22 2026): "No those are just a waste of space and code don't
// need those toast messages up there."
//
// That came right after the owner asked for a list of everything that reaches the
// toast banner and saw it: ~95 success and ~17 info confirmations ("Device settings
// saved", "Note saved", "Catalog synced", "Swipe logged", "Data synced", ...). He does
// not want those on screen at all, so they are silenced app-wide here rather than at
// 110+ call sites - the calls stay, they simply log to the console instead of drawing
// a card. Nothing functional changes: a toast was never the write itself.
//
// Still shown: errors (something failed and the owner must know) and warnings (a real
// problem such as "no subscriptions found"). Those are the only cards the banner draws
// now, which also means the old two-card cap and the 8-second repeat drop are gone -
// with only failures on screen there is nothing to flood.
import { toast } from 'sonner';

const SILENCED = ['success', 'info'];

const messageText = (message) => {
  if (typeof message === 'string') return message;
  if (message && typeof message === 'object') {
    if (typeof message.title === 'string') return message.title;
    if (typeof message.label === 'string') return message.label;
    if (typeof message.description === 'string') return message.description;
  }
  return '';
};

let installed = false;

export function installToastGuard() {
  if (installed) return;
  installed = true;

  SILENCED.forEach((method) => {
    const original = toast[method];
    if (typeof original !== 'function') return;
    toast[method] = function silentToast(message, options) {
      // Logged, not drawn: keeps the trail for debugging without taking screen space.
      const text = messageText(message);
      if (text) console.info(`[toast:${method}] ${text}`);
      // A caller that expects a toast id (e.g. toast.dismiss(id) later) still gets one.
      if (options && options.id) return options.id;
      return '';
    };
  });
}

installToastGuard();

export default toast;
