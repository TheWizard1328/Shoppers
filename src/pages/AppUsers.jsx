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
  const mergedUsers = appUsers.map(appUser => {
    const authUser = authUsers.find(u => u.id === appUser.user_id);
    return {
      ...appUser,
      email: authUser?.email || 'Unknown',
      full_name: authUser?.full_name || 'Unknown',
      platform_role: authUser?.role || 'user'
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

          {/* Fixed Table Headers */}
          <Card>
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead className="bg-white dark:bg-slate-900 border-b">
                    <tr>
                      <th className="text-left p-3 font-semibold text-slate-700 dark:text-slate-300">User Name</th>
                      <th className="text-left p-3 font-semibold text-slate-700 dark:text-slate-300">Full Name</th>
                      <th className="text-left p-3 font-semibold text-slate-700 dark:text-slate-300">Email</th>
                      <th className="text-left p-3 font-semibold text-slate-700 dark:text-slate-300">App Roles</th>
                      <th className="text-left p-3 font-semibold text-slate-700 dark:text-slate-300">Status</th>
                      <th className="text-left p-3 font-semibold text-slate-700 dark:text-slate-300">Phone</th>
                      <th className="text-right p-3 font-semibold text-slate-700 dark:text-slate-300">Actions</th>
                    </tr>
                  </thead>
                </table>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>

      {/* Scrollable Content - Table Body Only */}
      <div className="flex-1 overflow-y-auto px-6 pb-6">
        <div className="max-w-7xl mx-auto">
          <Card>
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="w-full">
                  <tbody>
                    {filteredUsers.map(user => (
                      <tr 
                        key={user.id} 
                        className="border-b hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800 cursor-pointer transition-colors"
                        onClick={() => handleEdit(user)}
                      >
                        <td className="p-3 font-medium">
                          <div className="flex items-center gap-2">
                            <div
                              className="w-2.5 h-2.5 rounded-full flex-shrink-0"
                              style={{ backgroundColor: getUserStatusIndicator(user) }}
                            />
                            {getDriverDisplayName(user)}
                          </div>
                        </td>
                        <td className="p-3 text-slate-600 dark:text-slate-400">{user.full_name}</td>
                        <td className="p-3 text-slate-600 dark:text-slate-400">{user.email}</td>
                        <td className="p-3">
                          <div className="flex flex-wrap gap-1">
                            {(user.app_roles || []).map(role => (
                              <Badge key={role} className={getRoleBadgeColor(user.app_roles)}>
                                {role}
                              </Badge>
                            ))}
                          </div>
                        </td>
                        <td className="p-3">
                          <Badge className={getStatusBadgeColor(user.status)}>
                            {user.status || 'active'}
                          </Badge>
                        </td>
                        {/* Modified Phone column to use formatPhoneNumber and tel: link */}
                        <td className="p-3">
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
                        {/* End of Modified Phone column */}
                        <td className="p-3">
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