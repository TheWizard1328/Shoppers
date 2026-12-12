// OWNER REQUEST Dec 12 2026: no sign-in field may grab focus on a phone or
// tablet, so the on-screen keyboard stays down until the user taps a field.
// A coarse pointer covers Android/iOS phones and tablets, and the UA test is
// the belt for a device that reports a fine pointer (some Android WebViews).
// Desktop returns false, so a ready field is still a convenience there.
export const isTouchDevice = () => {
  if (typeof window === 'undefined') return false;
  try {
    if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return true;
  } catch { /* matchMedia unavailable, fall through to the UA test */ }
  return /Android|iPhone|iPad|iPod|Mobile/i.test(String(navigator?.userAgent || ''));
};

// Use as <Input autoFocus={shouldAutoFocus()} />. Evaluated at mount, which is
// when the keyboard decision matters.
export const shouldAutoFocus = () => !isTouchDevice();
