import { userHasRole } from '@/components/utils/userRoles';

export const canShowExportRoute = (currentUser) => {
  if (!currentUser) return false;
  // OWNER RULE (Dec 7 2026): route export is dispatchers and admins only. Drivers
  // have no use for the multi-day route list, so the button is not shown to them.
  return userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'admin');
};

export const getUserAvatarGradient = (currentUser) => {
  if (userHasRole(currentUser, 'admin')) return 'linear-gradient(135deg, #3b82f6, #2563eb)';
  if (userHasRole(currentUser, 'dispatcher')) return 'linear-gradient(135deg, #ef4444, #dc2626)';
  if (userHasRole(currentUser, 'driver')) return 'linear-gradient(135deg, #10b981, #059669)';
  return 'linear-gradient(135deg, #9ca3af, #6b7280)';
};