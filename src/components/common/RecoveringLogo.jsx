import React, { useEffect, useState } from 'react';

/**
 * A logo that heals itself.
 *
 * OWNER REPORT Dec 28 2026: "the app logo fails to load when offline and does not
 * recover when data resumes." Both logo sites gave up for the whole session after
 * one or two failed loads (MobileHeader after ONE), so a cold start with no signal
 * parked the green "Rx" fallback box permanently, even once data came back.
 *
 * Rules: a failed load never parks the fallback for good. It is retried when the
 * browser reports `online`, when the tab becomes visible again, and on a slow
 * timer, each with a cache-buster so a cached failure is not reused. The fallback
 * renders meanwhile so the header never shows a broken-image icon.
 */
const RETRY_INTERVAL_MS = 20000;

export default function RecoveringLogo({ src, alt = 'RxDeliver', className, style, title, onClick, fallback = null, onLoadState }) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => { setFailed(false); setAttempt(0); }, [src]);

  useEffect(() => {
    if (!failed) return undefined;
    const retry = () => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      setAttempt((n) => n + 1);
      setFailed(false);
    };
    const onVisible = () => { if (document.visibilityState === 'visible') retry(); };
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', onVisible);
    const timer = setInterval(retry, RETRY_INTERVAL_MS);
    return () => {
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
    };
  }, [failed]);

  useEffect(() => { try { onLoadState?.(failed ? 'failed' : 'ok'); } catch (_) {} }, [failed, onLoadState]);

  if (!src || failed) return fallback;
  const bust = attempt > 0 ? `${src}${String(src).includes('?') ? '&' : '?'}logoRetry=${attempt}` : src;
  return <img src={bust} alt={alt} className={className} style={style} title={title} onClick={onClick} onError={() => setFailed(true)} />;
}
