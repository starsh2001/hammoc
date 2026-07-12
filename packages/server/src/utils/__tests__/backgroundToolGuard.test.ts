import { describe, it, expect } from 'vitest';
import { denyBackgroundBash } from '../backgroundToolGuard.js';

describe('denyBackgroundBash', () => {
  it('blocks a Bash call with run_in_background: true', () => {
    const result = denyBackgroundBash('Bash', {
      command: 'node server.js',
      run_in_background: true,
    });
    expect(result?.behavior).toBe('deny');
    // The deny carries an instructional message steering to OS-level detach.
    if (result?.behavior === 'deny') {
      expect(result.message).toMatch(/background/i);
      expect(result.message).toMatch(/detach|Start-Process|nohup/i);
    }
  });

  it('lets a normal foreground Bash call through (null)', () => {
    expect(denyBackgroundBash('Bash', { command: 'ls -la' })).toBeNull();
  });

  it('lets Bash with run_in_background: false through (null)', () => {
    expect(
      denyBackgroundBash('Bash', { command: 'ls', run_in_background: false }),
    ).toBeNull();
  });

  it('does NOT touch background sub-agents — only Bash is in scope', () => {
    // Task/Agent run_in_background is intentionally allowed (parallel sub-agents stay).
    expect(
      denyBackgroundBash('Task', { prompt: 'do x', run_in_background: true }),
    ).toBeNull();
  });

  it('requires a strict boolean true (a truthy string must not trip it)', () => {
    expect(
      denyBackgroundBash('Bash', { command: 'ls', run_in_background: 'true' }),
    ).toBeNull();
  });

  it('tolerates non-object input without throwing', () => {
    expect(denyBackgroundBash('Bash', null)).toBeNull();
    expect(denyBackgroundBash('Bash', undefined)).toBeNull();
    expect(denyBackgroundBash('Bash', 'nope')).toBeNull();
  });
});
