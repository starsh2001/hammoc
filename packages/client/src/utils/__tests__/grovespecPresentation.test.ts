/**
 * grovespecPresentation Tests
 * [Source: Story 42.2 - Task 1.3]
 */

import { describe, it, expect } from 'vitest';
import { GROVESPEC_NODE_STATUSES, GROVESPEC_RECORD_STATUSES } from '@hammoc/shared';
import { getGrovespecStatusPresentation, GROVESPEC_FINISHED_STATUS } from '../grovespecPresentation';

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

describe('getGrovespecStatusPresentation — format 2 (GroveSpec 1.0) records', () => {
  it('returns a known presentation for each of the three record statuses, with no per-node step', () => {
    const labels = { planned: 'planned', 'in-progress': 'inProgress', built: 'built' } as Record<string, string>;
    for (const status of GROVESPEC_RECORD_STATUSES) {
      const p = getGrovespecStatusPresentation(status, '2');
      expect(p.known).toBe(true);
      expect(p.labelKey).toBe(`overview.grovespecRecord.${labels[status]}`);
      expect(p.dot).toBeTruthy();
      expect(p.bar).toBeTruthy();
      expect(p.pill).toBeTruthy();
      // The runtime routes packages; a record names no next step of its own.
      expect(p.nextStep).toBeNull();
    }
  });

  it('keeps each format to its own statuses: a format-1 status is unknown in format 2, and the reverse', () => {
    expect(getGrovespecStatusPresentation('done', '2').known).toBe(false);
    expect(getGrovespecStatusPresentation('approved', '2').known).toBe(false);
    // Format 1 is unchanged: in-progress stays an opaque value there.
    expect(getGrovespecStatusPresentation('in-progress').known).toBe(false);
    expect(getGrovespecStatusPresentation('in-progress', '1').labelKey).toBe('overview.grovespecStatus.unknown');
    expect(getGrovespecStatusPresentation('built').known).toBe(false);
  });

  it('names each format\'s finished status', () => {
    expect(GROVESPEC_FINISHED_STATUS).toEqual({ '1': 'done', '2': 'built' });
  });
});
