import { userHasRole } from '../utils/userRoles';

export const getUserAvatarGradient = (currentUser) => {
  if (userHasRole(currentUser, 'admin')) return 'bg-gradient-to-br from-blue-500 to-blue-600';
  if (userHasRole(currentUser, 'dispatcher')) return 'bg-gradient-to-br from-red-500 to-red-600';
  // OWNER REQUEST (Dec 14 2026): "This user badge Avatar has a color for
  // administrators drivers app owner and dispatchers now we need a color for
  // store owners." Purple, because blue/red/emerald/gray are already spoken for.
  // Ranked above driver so an account that is both reads as the store owner.
  if (userHasRole(currentUser, 'store_owner')) return 'bg-gradient-to-br from-purple-500 to-purple-600';
  if (userHasRole(currentUser, 'driver')) return 'bg-gradient-to-br from-emerald-500 to-emerald-600';
  return 'bg-gradient-to-br from-gray-400 to-gray-500';
};