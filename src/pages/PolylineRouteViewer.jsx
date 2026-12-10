import React, { useState, useEffect, useMemo } from 'react';
import { Loader2, AlertCircle, MapPin } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { getEffectiveUser } from '@/components/utils/auth';
import { userHasRole, isAppOwner } from '@/components/utils/userRoles';
import { useAppData } from '@/components/utils/AppDataContext';
import PolylineViewer from '@/components/admin/PolylineViewer';

/**
 * Polyline Route Viewer — standalone page.
 *
 * OWNER REQUEST (Dec 9 2026): "move the polyline Route Viewer out of admin
 * Utilities and onto a sidebar link in the Admin Section bellow the Admin
 * Metrics". It used to be the Routes sub-tab inside Admin Utilities > Data,
 * which meant two clicks and a tab strip to reach it, and the tab unmounted the
 * viewer whenever any other data tab was open. The viewer itself is unchanged
 * (PolylineViewer keeps its own state, map, filters and breadcrumb handling);
 * this page only supplies the user list it resolves driver names from and gives
 * it a full-height container to live in.
 */
export default function PolylineRouteViewer() {
  const { appUsers = [] } = useAppData();
  const [currentUser, setCurrentUser] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const check = async () => {
      try {
        const user = await getEffectiveUser();
        setCurrentUser(user);
      } catch (_) {
        // fall through to the access-denied card below
      } finally {
        setLoading(false);
      }
    };
    check();
  }, []);

  // The viewer resolves a driver id against this list (id or user_id), so
  // normalise AppUsers the same way Admin Utilities did before it handed
  // mergedUsers to the Routes tab.
  const viewerUsers = useMemo(() => {
    if (!Array.isArray(appUsers)) return [];
    return appUsers.
      filter((u) => u && u.user_name) .
      map((u) => ({ ...u, id: u.user_id || u.id, user_id: u.user_id || u.id }));
  }, [appUsers]);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: 'var(--bg-slate-50)' }}>
        <Loader2 className="w-8 h-8 animate-spin text-emerald-500" />
        <span className="ml-3 text-lg text-label">Loading...</span>
      </div>
    );
  }

  if (!currentUser || !(isAppOwner(currentUser) || userHasRole(currentUser, 'admin'))) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: 'var(--bg-slate-50)' }}>
        <Card className="p-8 text-center bg-surface border-surface">
          <AlertCircle className="w-12 h-12 mx-auto mb-4 text-red-500" />
          <h2 className="text-xl font-bold mb-2 text-body">Access Denied</h2>
          <p className="text-label">Only admins can access the Route Viewer.</p>
        </Card>
      </div>
    );
  }

  return (
    <div className="w-full flex flex-col" style={{ background: 'var(--bg-slate-50)', height: '100%', overflow: 'hidden' }}>
      <div className="flex-shrink-0 px-2 md:px-3 pt-2 md:pt-3 pb-2 flex items-center gap-2" style={{ background: 'var(--bg-slate-50)' }}>
        <MapPin className="w-5 h-5 md:w-6 md:h-6 text-emerald-600" />
        <h1 className="text-xl md:text-3xl font-bold text-body">Polyline Route Viewer</h1>
      </div>
      <div className="flex-1 min-h-0 flex flex-col px-2 md:px-3 pb-3">
        <PolylineViewer users={viewerUsers} />
      </div>
    </div>
  );
}
