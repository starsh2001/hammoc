/**
 * methodologyPresentation Tests
 * [Source: Story 43.3 - Task 5.1]
 */

import { describe, it, expect } from 'vitest';
import type { Methodology } from '@hammoc/shared';
import { getMethodologyBadge } from '../methodologyPresentation';

describe('getMethodologyBadge', () => {
  it('returns the BMad badge with the current blue color class', () => {
    const badge = getMethodologyBadge('bmad');
    expect(badge).not.toBeNull();
    expect(badge?.label).toBe('BMad v4');
    // Preserves the pre-generalization badge color (regression pin).
    expect(badge?.colorClass).toContain('bg-blue-100');
  });

  it('returns the GroveSpec badge', () => {
    const badge = getMethodologyBadge('grovespec');
    expect(badge?.label).toBe('GroveSpec');
    expect(badge?.colorClass).toContain('bg-green-100');
  });

  it('returns the WeaveDoc badge in the overlay accent color, not amber', () => {
    const badge = getMethodologyBadge('weavedoc');
    expect(badge?.label).toBe('WeaveDoc');
    // Matches the WeaveDoc overview accent (ISSUE-127). Amber is reserved for
    // "needs attention" inside that overlay, so it must not be the identity color.
    expect(badge?.colorClass).toContain('bg-violet-100');
    expect(badge?.colorClass).not.toContain('amber');
  });

  it('returns null for none (no badge)', () => {
    expect(getMethodologyBadge('none')).toBeNull();
  });

  it('returns null for an unknown methodology value', () => {
    // A methodology the map does not know about — defensive lookup falls to null.
    expect(getMethodologyBadge('spec-kit' as Methodology)).toBeNull();
  });

  it('returns null for undefined (stale fixtures / not-yet-loaded projects)', () => {
    expect(getMethodologyBadge(undefined as unknown as Methodology)).toBeNull();
  });
});
