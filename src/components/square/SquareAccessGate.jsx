import React from 'react';
import { useUser } from '@/components/utils/UserContext';
import { isSquareBlocked } from '@/components/utils/userRoles';

/**
 * SquareAccessGate — refuses every Square page to a blocked account.
 *
 * OWNER DIRECTIVE (Dec 15 2026): "need to fix it so that Riyaz does not see the
 * Square Card Balances link or page", then "Actually Riyaz Should not see any of
 * the Square links or pages." The sidebar rows and the mobile tabs are already
 * hidden for a blocked account; this closes the pages themselves, so a bookmark,
 * a typed URL, a stale tab or an in-app deep link cannot open one. Nothing is
 * fetched and no Square data is rendered — the children never mount.
 *
 * Wrapped around the Square routes in App.jsx, inside the router and inside the
 * Layout's UserProvider, so useUser() resolves normally.
 */
export default function SquareAccessGate({ children }) {
  const { currentUser } = useUser();
  if (isSquareBlocked(currentUser)) {
    return (
      <div className="h-full flex items-center justify-center p-6">
        <div className="max-w-sm text-center">
          <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">Square isn't available on this account</h1>
          <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">
            Square card balances, COD collection, card locations and the finance audit belong to the App Owner. Ask them if you need a card topped up or a COD checked.
          </p>
        </div>
      </div>
    );
  }
  return children;
}
