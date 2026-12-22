"use client";
import React, { useEffect, useState } from "react";
import { Toaster as Sonner, toast } from "sonner"
import { isAppDarkTheme } from "@/lib/utils"

const Toaster = ({
  ...props
}) => {
  // Sonner used to read next-themes' useTheme(), whose default is "system" —
  // so toasts styled themselves from the WINDOWS/macOS color scheme instead of
  // the app's own theme setting (owner report Nov 11 2026: pieces going dark
  // while the app was Light). The toast theme now comes from the app's theme
  // classes and follows them live.
  const [theme, setTheme] = useState(() => isAppDarkTheme() ? "dark" : "light");

  useEffect(() => {
    // Coalesced with requestAnimationFrame so a theme flip (which rewrites the
    // <html> class list several times) cannot trigger a burst of re-renders.
    let raf = 0;
    const sync = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const next = isAppDarkTheme() ? "dark" : "light";
        setTheme((prev) => (prev === next ? prev : next));
      });
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => {
      observer.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  // OWNER REQUEST (Dec 20 2026): "A top on these toast messages should also
  // clear them" (a tap). Sonner does not dismiss on click - it only offers a
  // close button, swipe, and its own timer - so a tap on the toast body did
  // nothing and the only way to get rid of one was to wait or swipe. A document
  // listener (the toaster is portaled to <body>, so a wrapper element cannot see
  // these clicks) dismisses the tapped toast by its data-testid, which is the id
  // we pass when creating it. Clicks on a toast's own action, cancel or close
  // button are left alone so those keep working.
  useEffect(() => {
    const onDocumentClick = (event) => {
      const target = event.target;
      if (!target || typeof target.closest !== "function") return;
      const el = target.closest("[data-sonner-toast]");
      if (!el) return;
      if (target.closest("[data-button]") || target.closest("[data-close-button]")) return;
      const id = el.getAttribute("data-testid");
      if (id) toast.dismiss(id);
      else toast.dismiss();
    };
    document.addEventListener("click", onDocumentClick);
    return () => document.removeEventListener("click", onDocumentClick);
  }, []);

  // Success and info toasts are silenced app-wide (see src/lib/toastGuard.js), so the
  // banner only ever draws errors and warnings now - the three-card stack is just the
  // ceiling for a burst of real failures, and no close button is needed since a tap
  // dismisses.
  //
  // SAFE-AREA OFFSET (owner report Dec 20 2026): "these toast messages are too
  // high on the screens for iOS devices it is rendered way up in the phones
  // notification area." Sonner's default top offset is a flat 32px from the top
  // of the VIEWPORT, and this app's WebView is edge-to-edge - the viewport starts
  // under the notch and the status bar - so on an iPhone the card landed in the
  // clock/notification band. The offset now comes from --app-toast-top, which is
  // the same safe-area variable every other fixed overlay in the app uses
  // (max of the native inset, env(safe-area-inset-top) and a sensible floor).
  // Both offset and mobileOffset must be passed: below 600px Sonner switches to
  // --mobile-offset-* and would otherwise fall back to its own 16px constant and
  // ignore the desktop value entirely.
  const toastOffset = { top: 'var(--app-toast-top, 1.5rem)' };
  return (
    (<Sonner
      theme={theme}
      className="toaster group"
      visibleToasts={3}
      offset={toastOffset}
      mobileOffset={toastOffset}
      toastOptions={{
        classNames: {
          toast:
            "group toast group-[.toaster]:bg-background group-[.toaster]:text-foreground group-[.toaster]:border-border group-[.toaster]:shadow-lg",
          description: "group-[.toast]:text-muted-foreground",
          actionButton:
            "group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
          cancelButton:
            "group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
        },
      }}
      {...props} />)
  );
}

export { Toaster }