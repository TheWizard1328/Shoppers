import React, { useState, useEffect } from 'react';
import { base44 } from '@/api/base44Client';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Plus, Pencil, Trash2, Search } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { getEffectiveUser } from '../components/utils/auth';
import AppUserForm from '../components/users/AppUserForm';
import { sortUsers } from '../components/utils/sorting';
import { getDriverDisplayName } from '../components/utils/driverUtils';
import { formatPhoneNumber } from '../components/utils/phoneFormatter';
import SmartRefreshIndicator from '../components/layout/SmartRefreshIndicator';
import { resolveDeliveryCompanyId } from '../components/utils/deliveryIdentity';

// OWNER REQUEST (Dec 20 2026): "on the users page I am not seeing the new
// columns for the users login dates and times." AppUser.last_seen_at and
// last_seen_device have been recorded since the presence work but nothing ever
// displayed them, so the table could not answer "who is actually using the app".
// These two columns surface both, split so the date and the time are each
// readable at a glance.
const lastSeenParts = (iso) => {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return {
    date: d.toLocaleDateString('en-US', sameYear
      ? { month: 'short', day: 'numeric' }
      : { month: 'short', day: 'numeric', year: 'numeric' }),
    time: d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
    relative: (() => {
      const mins = Math.floor((Date.now() - d.getTime()) / 60000);
      if (mins < 1) return 'just now';
      if (mins < 60) return `${mins} min ago`;
      const hours = Math.floor(mins / 60);
      if (hours < 24) return `${hours} h ago`;
      const days = Math.floor(hours / 24);
      return days === 1 ? '1 day ago' : `${days} days ago`;
    })(),
    full: d.toLocaleString('en-US'),
  };
};

export default function AppUsers() {
  const [appUsers, setAppUsers] = useState([]);
  const [authUsers, setAuthUsers] = useState([]);
  const [stores, setStores] = useState([]);
  const [companies, setCompanies] = useState([]);
  const [cities, setCities] = useState([]);
  const [currentUser, setCurrentUser] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [editingAppUser, setEditingAppUser] = useState(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    loadData();
  }, []);

  // Real-time WebSocket subscription for AppUser entity changes
  useEffect(() => {
    const unsubscribe = base44.entities.AppUser.subscribe((event) => {
      if (!event) return;
      if (event.type === 'delete') {
        setAppUsers(prev => prev.filter(u => u.id !== event.id));
      } else if (event.data) {
        setAppUsers(prev => {
          const exists = prev.some(u => u.id === event.data.id);
          if (exists) return prev.map(u => u.id === event.data.id ? { ...u, ...event.data } : u);
          return [...prev, event.data];
        });
      }
    });
    return unsubscribe;
  }, []);

  // Subscribe to live location/heartbeat broadcasts from the layout's smart refresh
  useEffect(() => {
    const handleDriverLocationsUpdated = (event) => {
      const updatedAppUsers = event?.detail?.appUsers;
      if (!Array.isArray(updatedAppUsers) || updatedAppUsers.length === 0) return;
      setAppUsers(prev => prev.map(u => {
        const updated = updatedAppUsers.find(au => au.id === u.id);
        return updated ? { ...u, ...updated } : u;
      }));
    };
    window.addEventListener('driverLocationsUpdated', handleDriverLocationsUpdated);
    return () => window.removeEventListener('driverLocationsUpdated', handleDriverLocationsUpdated);
  }, []);

  const loadData = async () => {
    setIsLoading(true);
    try {
      const user = await getEffectiveUser();
      setCurrentUser(user);

      const [appUsersData, authUsersData, storesData, citiesData, companiesData] = await Promise.all([
        base44.entities.AppUser.list(),
        base44.entities.User.list(),
        base44.entities.Store.list(),
        base44.entities.City.list(),
        base44.entities.Company.list()
      ]);

      setAppUsers(appUsersData || []);
      setAuthUsers(authUsersData || []);
      setStores(storesData || []);
      setCities(citiesData || []);
      setCompanies(companiesData || []);
    } catch (error) {
      console.error('Error loading data:', error);
    } finally {
      setIsLoading(false);
    }
  };

  const handleSave = async (appUserData) => {
    try {
      if (editingAppUser) {
        await base44.entities.AppUser.update(editingAppUser.id, appUserData);
        // Update local state immediately
        setAppUsers(prev => prev.map(u => u.id === editingAppUser.id ? { ...u, ...appUserData, updated_date: new Date().toISOString() } : u));
      } else {
        // COMPANY (owner report Dec 2 2026): the App User form has no company field, so
        // a new user was saved with no company_id (Mathew, Nov 15) and every Payroll
        // record derived from that user was blank too. Stamp it on create.
        const newAppUser = await base44.entities.AppUser.create({
          ...appUserData,
          company_id: appUserData.company_id || currentUser?.company_id || resolveDeliveryCompanyId(currentUser)
        });
        // Add to local state immediately
        setAppUsers(prev => [...prev, newAppUser]);
      }
      setShowForm(false);
      setEditingAppUser(null);
    } catch (error) {
      console.error('Error saving app user:', error);
      alert(`Failed to save user: ${error.message}`);
    }
  };

  const handleDelete = async (id) => {
    if (window.confirm('Are you sure you want to delete this user? This will not delete their login credentials.')) {
      try {
        await base44.entities.AppUser.delete(id);
        // Update local state immediately
        setAppUsers(prev => prev.filter(u => u.id !== id));
      } catch (error) {
        console.error('Error deleting app user:', error);
        alert('Failed to delete user.');
      }
    }
  };

  const handleEdit = (appUser) => {
    setEditingAppUser(appUser);
    setShowForm(true);
  };

  // Merge AppUser with auth User data for display
  // owner request Dec 14 2026: the table now shows which company a user belongs to, so each row
  // carries the names of its companies (company_ids, with company_id as the fallback for older rows).
  const companyNameById = companies.reduce((acc, c) => { acc[c.id] = c.name; return acc; }, {});
  const mergedUsers = appUsers.map(appUser => {
    const authUser = authUsers.find(u => u.id === appUser.user_id);
    const companyIds = (Array.isArray(appUser.company_ids) && appUser.company_ids.length)
      ? appUser.company_ids
      : (appUser.company_id ? [appUser.company_id] : []);
    return {
      ...appUser,
      email: authUser?.email || 'Unknown',
      full_name: authUser?.full_name || 'Unknown',
      platform_role: authUser?.role || 'user',
      company_names: companyIds.map(id => companyNameById[id]).filter(Boolean)
    };
  });

  const filteredUsers = sortUsers(mergedUsers.filter(user =>
    user.user_name?.toLowerCase().includes(searchQuery.toLowerCase()) ||
    user.full_name?.toLowerCase().includes(searchQuery.toLowerCase()) ||
    user.email?.toLowerCase().includes(searchQuery.toLowerCase())
  ));

  // Dark-mode fix (Sep 29 2026): these badge classes had NO dark: variants at
  // all, so in dark mode they kept their light pastel backgrounds (bg-purple-100,
  // bg-blue-100, bg-emerald-100) with dark text (text-purple-800, etc.) — nearly
  // unreadable against the page's dark background, looking washed-out/ghosted.
  // Fixed with proper dark counterparts: saturated-900/40 background + light-300
  // text + a matching border, the standard shadcn dark-badge pattern.
  const getRoleBadgeColor = (roles) => {
    if (roles?.includes('admin')) return 'bg-purple-100 text-purple-800 border-purple-200 dark:bg-purple-900/40 dark:text-purple-300 dark:border-purple-700/50';
    if (roles?.includes('dispatcher')) return 'bg-blue-100 text-blue-800 border-blue-200 dark:bg-blue-900/40 dark:text-blue-300 dark:border-blue-700/50';
    return 'bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-700/50';
  };

  const getStatusBadgeColor = (status) => {
    return status === 'active'
      ? 'bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-700/50'
      : 'bg-slate-100 text-slate-800 border-slate-200 dark:bg-slate-700 dark:text-slate-200 dark:border-slate-600';
  };

  const getUserStatusIndicator = (user) => {
    const status = user.driver_status || 'off_duty';

    if (status === 'online' || status === 'on_duty') {
      if (!user.location_updated_at) return '#cbd5e1'; // gray (no heartbeat ever)
      const diffMinutes = (Date.now() - new Date(user.location_updated_at).getTime()) / 60000;
      if (diffMinutes < 5) return '#10b981';  // green  (active < 5 min)
      if (diffMinutes < 30) return '#f97316'; // orange (inactive 5-30 min)
      return '#cbd5e1';                        // gray   (offline > 30 min)
    }

    return '#cbd5e1'; // gray (off_duty)
  };

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-800 flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin w-8 h-8 border-4 border-emerald-500 border-t-transparent rounded-full mx-auto mb-4"></div>
          <p>Loading users...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-slate-50 dark:bg-slate-800">
      {/* Fixed Header */}
      <div className="flex-shrink-0 p-6 pb-0">
        <div className="max-w-7xl mx-auto space-y-4">
          <div className="flex justify-between items-center">
            <div className="flex items-center gap-3">
              <SmartRefreshIndicator inline={true} />
              <h1 className="text-3xl font-bold text-slate-900 dark:text-slate-100">App Users</h1>
              <p className="text-slate-600 dark:text-slate-400 mt-1">Manage application-specific user data and roles</p>
            </div>
            <Button onClick={() => { setEditingAppUser(null); setShowForm(true); }} className="bg-emerald-500 hover:bg-emerald-600">
              + Add User
            </Button>
          </div>

          <Card>
            <CardHeader className="pb-3">
              <div className="flex items-center gap-4">
                <div className="relative flex-1">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 dark:text-slate-400" />
                  <Input
                    placeholder="Search by name or email..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="pl-10"
                  />
                </div>
              </div>
            </CardHeader>
          </Card>

        </div>
      </div>

      {/* Users table (owner request Dec 14 2026): a single table with a sticky header, so the
          headers and the cells share one set of column widths instead of two tables guessing at
          each other, and a Company column sits between Email and App Roles. */}
      <div className="flex-1 overflow-y-auto px-6 pb-6">
        <div className="max-w-7xl mx-auto">
          <Card>
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1180px] table-fixed">
                  <colgroup>
                    <col style={{ width: '13%' }} />
                    <col style={{ width: '11%' }} />
                    <col style={{ width: '15%' }} />
                    <col style={{ width: '11%' }} />
                    <col style={{ width: '8%' }} />
                    <col style={{ width: '7%' }} />
                    <col style={{ width: '13%' }} />
                    <col style={{ width: '9%' }} />
                    <col style={{ width: '8%' }} />
                    <col style={{ width: '5%' }} />
                  </colgroup>
                  <thead className="sticky top-0 z-10 bg-white dark:bg-slate-900 border-b">
                    <tr>
                      <th className="text-left px-3 py-3 font-semibold whitespace-nowrap text-slate-700 dark:text-slate-300">User Name</th>
                      <th className="text-left px-3 py-3 font-semibold whitespace-nowrap text-slate-700 dark:text-slate-300">Full Name</th>
                      <th className="text-left px-3 py-3 font-semibold whitespace-nowrap text-slate-700 dark:text-slate-300">Email</th>
                      <th className="text-left px-3 py-3 font-semibold whitespace-nowrap text-slate-700 dark:text-slate-300">Company</th>
                      <th className="text-left px-3 py-3 font-semibold whitespace-nowrap text-slate-700 dark:text-slate-300">App Roles</th>
                      <th className="text-left px-3 py-3 font-semibold whitespace-nowrap text-slate-700 dark:text-slate-300">Status</th>
                      <th className="text-left px-3 py-3 font-semibold whitespace-nowrap text-slate-700 dark:text-slate-300">Last Seen</th>
                      <th className="text-left px-3 py-3 font-semibold whitespace-nowrap text-slate-700 dark:text-slate-300">Device</th>
                      <th className="text-left px-3 py-3 font-semibold whitespace-nowrap text-slate-700 dark:text-slate-300">Phone</th>
                      <th className="text-right px-3 py-3 font-semibold whitespace-nowrap text-slate-700 dark:text-slate-300">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredUsers.map(user => (
                      <tr 
                        key={user.id} 
                        className="border-b hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800 cursor-pointer transition-colors"
                        onClick={() => handleEdit(user)}
                      >
                        <td className="px-3 py-3 align-middle font-medium">
                          <div className="flex items-center gap-2 min-w-0">
                            <div
                              className="w-2.5 h-2.5 rounded-full flex-shrink-0"
                              style={{ backgroundColor: getUserStatusIndicator(user) }}
                            />
                            <span className="truncate">{getDriverDisplayName(user)}</span>
                          </div>
                        </td>
                        <td className="px-3 py-3 align-middle text-slate-600 dark:text-slate-400">
                          <div className="truncate" title={user.full_name || ''}>{user.full_name}</div>
                        </td>
                        <td className="px-3 py-3 align-middle text-slate-600 dark:text-slate-400">
                          <div className="truncate" title={user.email || ''}>{user.email}</div>
                        </td>
                        <td className="px-3 py-3 align-middle">
                          {user.company_names?.length ? (
                            <div className="flex flex-wrap gap-1">
                              {user.company_names.map((name) => (
                                <Badge key={name} variant="outline" className="font-normal whitespace-nowrap">
                                  {name}
                                </Badge>
                              ))}
                            </div>
                          ) : (
                            <span className="text-slate-400 dark:text-slate-400">—</span>
                          )}
                        </td>
                        <td className="px-3 py-3 align-middle">
                          <div className="flex flex-wrap gap-1">
                            {(user.app_roles || []).map(role => (
                              <Badge key={role} className={getRoleBadgeColor(user.app_roles)}>
                                {role}
                              </Badge>
                            ))}
                          </div>
                        </td>
                        <td className="px-3 py-3 align-middle">
                          <Badge className={getStatusBadgeColor(user.status)}>
                            {user.status || 'active'}
                          </Badge>
                        </td>
                        <td className="px-3 py-3 align-middle whitespace-nowrap">
                          {(() => {
                            const seen = lastSeenParts(user.last_seen_at);
                            if (!seen) {
                              return (
                                <span
                                  className="text-slate-400 dark:text-slate-500"
                                  title="No app open recorded since presence tracking began"
                                >
                                  Never
                                </span>
                              );
                            }
                            return (
                              <div title={`${seen.full} (${seen.relative})`}>
                                <div className="text-slate-700 dark:text-slate-200">{seen.date}</div>
                                <div className="text-xs text-slate-500 dark:text-slate-400">
                                  {seen.time} · {seen.relative}
                                </div>
                              </div>
                            );
                          })()}
                        </td>
                        <td className="px-3 py-3 align-middle">
                          {user.last_seen_device ? (
                            <div className="truncate text-slate-600 dark:text-slate-400" title={user.last_seen_device}>
                              {user.last_seen_device}
                            </div>
                          ) : (
                            <span className="text-slate-400 dark:text-slate-500">—</span>
                          )}
                        </td>
                        <td className="px-3 py-3 align-middle whitespace-nowrap">
                          {user.phone ? (
                            <a
                              href={`tel:${user.phone}`}
                              className="text-blue-600 hover:underline"
                            >
                              {formatPhoneNumber(user.phone)}
                            </a>
                          ) : (
                            <span className="text-slate-400 dark:text-slate-400">—</span>
                          )}
                        </td>
                        <td className="px-3 py-3 align-middle">
                          <div className="flex justify-end gap-2">
                            <Button 
                              size="sm" 
                              variant="ghost" 
                              onClick={(e) => {
                                e.stopPropagation();
                                handleEdit(user);
                              }}
                            >
                              <Pencil className="w-4 h-4" />
                            </Button>
                            <Button 
                              size="sm" 
                              variant="ghost" 
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDelete(user.id);
                              }}
                              className="text-red-600 hover:text-red-700"
                            >
                              <Trash2 className="w-4 h-4" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>

      {showForm && (
        <AppUserForm
          appUser={editingAppUser}
          authUsers={authUsers}
          stores={stores}
          cities={cities}
          companies={companies}
          onSave={handleSave}
          onCancel={() => { setShowForm(false); setEditingAppUser(null); }}
        />
      )}
    </div>
  );
}