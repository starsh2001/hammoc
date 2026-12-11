/**
 * grovespecPresentation Tests
 * [Source: Story 42.2 - Task 1.3]
 */

import { describe, it, expect } from 'vitest';
import { GROVESPEC_NODE_STATUSES } from '@hammoc/shared';
import { getGrovespecStatusPresentation } from '../grovespecPresentation';

describe('getGrovespecStatusPresentation', () => {
  it('returns a known presentation for each of the 7 enum statuses', () => {
    for (const status of GROVESPEC_NODE_STATUSES) {
      const p = getGrovespecStatusPresentation(status);
      expect(p.known).toBe(true);
      expect(p.labelKey).toBe(`overview.grovespecStatus.${status}`);
      expect(p.dot).toBeTruthy();
      expect(p.bar).toBeTruthy();
      expect(p.pill).toBeTruthy();
    }
  });

  it('maps the WORKFLOW next-step contract (sketch→grow · draft→verify · approved→implement · implemented→review · fixed→review)', () => {
    expect(getGrovespecStatusPresentation('sketch').nextStep).toBe('grow');
    expect(getGrovespecStatusPresentation('draft').nextStep).toBe('verify');
    expect(getGrovespecStatusPresentation('approved').nextStep).toBe('implement');
    expect(getGrovespecStatusPresentation('implemented').nextStep).toBe('review');
    expect(getGrovespecStatusPresentation('fixed').nextStep).toBe('review');
  });

  it('maps reviewed (human confirm gate) and done (terminal) to no next step', () => {
    expect(getGrovespecStatusPresentation('reviewed').nextStep).toBeNull();
    expect(getGrovespecStatusPresentation('done').nextStep).toBeNull();
  });

  it('returns the gray fallback for out-of-enum verbatim values (42.1 contract)', () => {
    // Real-world example: legacy sandbox trees carry 'in-progress'.
    const p = getGrovespecStatusPresentation('in-progress');
    expect(p.known).toBe(false);
    expect(p.labelKey).toBe('overview.grovespecStatus.unknown');
    expect(p.nextStep).toBeNull();
    expect(p.dot).toContain('gray');
    expect(p.pill).toContain('gray');
  });

  it('returns the gray fallback for undefined status', () => {
    const p = getGrovespecStatusPresentation(undefined);
    expect(p.known).toBe(false);
    expect(p.nextStep).toBeNull();
  });

  it('returns the fallback for the empty string (no accidental enum match)', () => {
    expect(getGrovespecStatusPresentation('').known).toBe(false);
  });
});
