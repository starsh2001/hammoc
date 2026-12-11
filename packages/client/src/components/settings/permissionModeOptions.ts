/**
 * The Claude permission modes as the settings screens name and describe them —
 * one list for the Claude global page, the project page and the help page, so a
 * mode added (or a default changed) cannot leave one screen describing an older
 * set. Screens differ only in what they add or withhold: Global prepends
 * "Last Used"; Project offers Bypass only while it is the stored override.
 */

import type { PermissionMode } from '@hammoc/shared';

export interface PermissionModeOption {
  value: PermissionMode;
  labelKey: string;
  descKey: string;
}

export const PERMISSION_MODE_OPTIONS: readonly PermissionModeOption[] = [
  { value: 'plan', labelKey: 'global.permissionModeLabel.plan', descKey: 'global.permissionDesc.plan' },
  { value: 'default', labelKey: 'global.permissionModeLabel.default', descKey: 'global.permissionDesc.default' },
  { value: 'acceptEdits', labelKey: 'global.permissionModeLabel.acceptEdits', descKey: 'global.permissionDesc.acceptEdits' },
  { value: 'auto', labelKey: 'global.permissionModeLabel.auto', descKey: 'global.permissionDesc.auto' },
  { value: 'bypassPermissions', labelKey: 'global.permissionModeLabel.bypass', descKey: 'global.permissionDesc.bypass' },
];
