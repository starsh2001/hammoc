import { describe, it, expect } from 'vitest';
import { REPRESENTATIVE_PERMISSION_SETTINGS, resolveRepresentativePermission } from '../project.js';

describe('resolveRepresentativePermission', () => {
  it('reads Bypass only when both engines hold the Bypass pair', () => {
    expect(resolveRepresentativePermission(REPRESENTATIVE_PERMISSION_SETTINGS.bypass)).toBe('bypass');
    expect(resolveRepresentativePermission(REPRESENTATIVE_PERMISSION_SETTINGS.auto)).toBe('auto');
  });

  it('reads anything else as Auto — absent keys and mixed values included', () => {
    expect(resolveRepresentativePermission({})).toBe('auto');
    expect(resolveRepresentativePermission({
      ...REPRESENTATIVE_PERMISSION_SETTINGS.bypass,
      codexSandboxPolicyOverride: 'workspace-write',
    })).toBe('auto');
    expect(resolveRepresentativePermission({ permissionModeOverride: 'plan' })).toBe('auto');
  });

  it('writes each engine in its own vocabulary', () => {
    expect(REPRESENTATIVE_PERMISSION_SETTINGS.auto).toEqual({
      permissionModeOverride: 'auto', codexApprovalPolicyOverride: 'auto', codexSandboxPolicyOverride: 'workspace-write',
    });
    expect(REPRESENTATIVE_PERMISSION_SETTINGS.bypass).toEqual({
      permissionModeOverride: 'bypassPermissions', codexApprovalPolicyOverride: 'never', codexSandboxPolicyOverride: 'danger-full-access',
    });
  });
});
