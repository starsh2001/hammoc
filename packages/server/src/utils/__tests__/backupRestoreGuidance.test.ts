/**
 * Story 49.4 (AC8): the post-restore guidance pure function — the 2-state branch
 * (empty = act, kept = informational) exercised exhaustively from fixtures (SM Decision 8).
 */

import { describe, it, expect } from 'vitest';
import type { BackupPlanReport } from '@hammoc/shared';
import { buildRestoreGuidance } from '../backupRestoreGuidance.js';
import { CREDENTIAL_EXCLUSIONS } from '../backupPlan.js';

const allPresent = (): Record<string, boolean> =>
  Object.fromEntries(CREDENTIAL_EXCLUSIONS.map((p) => [p, true]));

const kindOf = (items: ReturnType<typeof buildRestoreGuidance>['items'], kind: string) =>
  items.find((item) => item.kind === kind)!;

describe('backupRestoreGuidance', () => {
  it('routine same-machine restore: everything kept, no alarms (SM Decision 8)', () => {
    const guidance = buildRestoreGuidance({
      credentialFileExists: allPresent(),
      redactedFieldsPreserved: true,
      planReport: { unclassified: [], ignored: [] },
    });
    // Every credential-family item reads `kept` — alarming on healthy credentials would
    // teach the owner to ignore the guidance that matters in a real disaster.
    for (const item of guidance.items) expect(item.state).toBe('kept');
    expect(guidance.planReportAvailable).toBe(true);
    // No unclassified item when the report lists none.
    expect(guidance.items.some((item) => item.kind === 'unclassified')).toBe(false);
  });

  it('disaster restore: every family reports empty with the missing files named', () => {
    const guidance = buildRestoreGuidance({
      credentialFileExists: {},
      redactedFieldsPreserved: false,
      planReport: null,
    });
    expect(kindOf(guidance.items, 'tls').state).toBe('empty');
    expect(kindOf(guidance.items, 'tls').detail).toEqual(['.hammoc/key.pem', '.hammoc/cert.pem']);
    expect(kindOf(guidance.items, 'web-push').state).toBe('empty');
    expect(kindOf(guidance.items, 'claude-login').state).toBe('empty');
    expect(kindOf(guidance.items, 'claude-login').detail).toEqual(['.hammoc/accounts.json']);
    expect(kindOf(guidance.items, 'codex-login').state).toBe('empty');
    expect(kindOf(guidance.items, 'auth-secrets').state).toBe('empty');
    expect(kindOf(guidance.items, 'credential-file').state).toBe('empty');
    expect(kindOf(guidance.items, 'redacted-field').state).toBe('empty');
    // Pre-report snapshot: the unclassified section renders "no information", not "all clear".
    expect(guidance.planReportAvailable).toBe(false);
  });

  it('every one of the nine exclusions is covered by exactly one item kind', () => {
    const guidance = buildRestoreGuidance({
      credentialFileExists: {},
      redactedFieldsPreserved: true,
      planReport: null,
    });
    const covered = guidance.items
      .filter((item) => item.kind !== 'redacted-field' && item.kind !== 'unclassified')
      .flatMap((item) => item.detail ?? []);
    expect(covered.sort()).toEqual([...CREDENTIAL_EXCLUSIONS].sort());
  });

  it('a PAIR is empty when either half is missing (tls, web-push)', () => {
    const exists = allPresent();
    exists['.hammoc/cert.pem'] = false;
    exists['.hammoc/push-subscriptions.json'] = false;
    const guidance = buildRestoreGuidance({
      credentialFileExists: exists,
      redactedFieldsPreserved: true,
      planReport: { unclassified: [], ignored: [] },
    });
    expect(kindOf(guidance.items, 'tls').state).toBe('empty');
    expect(kindOf(guidance.items, 'tls').detail).toEqual(['.hammoc/cert.pem']);
    expect(kindOf(guidance.items, 'web-push').state).toBe('empty');
    expect(kindOf(guidance.items, 'claude-login').state).toBe('kept');
  });

  it('the redaction verdict follows reinjection, and the field is always named', () => {
    const kept = buildRestoreGuidance({
      credentialFileExists: allPresent(),
      redactedFieldsPreserved: true,
      planReport: null,
    });
    expect(kindOf(kept.items, 'redacted-field').state).toBe('kept');
    expect(kindOf(kept.items, 'redacted-field').detail).toEqual([
      'preferences.json:telegram.botToken',
    ]);

    const lost = buildRestoreGuidance({
      credentialFileExists: allPresent(),
      redactedFieldsPreserved: false,
      planReport: null,
    });
    expect(kindOf(lost.items, 'redacted-field').state).toBe('empty');
  });

  it('lists unclassified entries from the snapshot-era plan report, names only', () => {
    const planReport: BackupPlanReport = {
      unclassified: [
        { scope: 'global', rootPath: 'C:/Users/o/.hammoc', name: 'account.json' },
        { scope: 'project', rootPath: 'D:/p/.hammoc', name: 'new-feature' },
      ],
      ignored: [],
    };
    const guidance = buildRestoreGuidance({
      credentialFileExists: allPresent(),
      redactedFieldsPreserved: true,
      planReport,
    });
    const item = kindOf(guidance.items, 'unclassified');
    expect(item.state).toBe('empty'); // fail-closed means their snapshot-era content is not back
    expect(item.detail).toEqual(['global:account.json', 'project:new-feature']);
    // Names only — no rootPath, no values.
    expect(JSON.stringify(item)).not.toContain('C:/Users');
  });
});
