import { userHasRole } from '@/components/utils/userRoles';

export const canShowExportRoute = (currentUser) => {
  if (!currentUser) return false;
  // OWNER RULE (Dec 7 2026, revised same day): every role gets the Route Dates
  // drawer, drivers included - Robert: "let's give the drivers access to it too,
  // didn't realize how useful it would be even for drivers even though they don't
  // have the print option". Print stays admin/dispatcher only (canPrintManifest in
  // DateListPanel already excludes drivers), and the drawer scopes a driver to his
  // own deliveries so nothing else is exposed.
  return userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'driver');
};

export const getUserAvatarGradient = (currentUser) => {
  if (userHasRole(currentUser, 'admin')) return 'linear-gradient(135deg, #3b82f6, #2563eb)';
  if (userHasRole(currentUser, 'dispatcher')) return 'linear-gradient(135deg, #ef4444, #dc2626)';
  // OWNER REQUEST (Dec 14 2026): store owners get their own avatar colour at the
  // bottom of the sidebar too (purple-500 -> purple-600, same as the mobile
  // header's tailwind gradient).
  if (userHasRole(currentUser, 'store_owner')) return 'linear-gradient(135deg, #a855f7, #9333ea)';
  if (userHasRole(currentUser, 'driver')) return 'linear-gradient(135deg, #10b981, #059669)';
  return 'linear-gradient(135deg, #9ca3af, #6b7280)';
};