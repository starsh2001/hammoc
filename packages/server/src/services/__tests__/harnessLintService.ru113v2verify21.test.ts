/**
 * RU-11.3 v2 verify21 신규-A (verdict #44) — lint rule 3 on the hook panel's unreadable-file
 * records. Each issue carries the file it is about (and shows the file's name), so two broken
 * hook files give two rows that each reach their own file. A folder in the file's place is
 * marked as such and gets a translated message instead of the server's English "not a file".
 */

import { describe, it, expect } from 'vitest';
import { evaluateParseErrors } from '../harnessLintService.js';
import { HARNESS_HOOK_EVENTS } from '@hammoc/shared';
import type { HarnessHookCard, HarnessHookListResponse, HarnessHookMalformedEntry } from '@hammoc/shared';

function bundleWith(malformed: HarnessHookMalformedEntry[]) {
  const cardsByEvent = Object.fromEntries(
    HARNESS_HOOK_EVENTS.map((e) => [e, [] as HarnessHookCard[]]),
  ) as HarnessHookListResponse['cardsByEvent'];
  return {
    skills: { cards: [], malformed: [] },
    mcps: { cards: [], malformed: [] },
    hooks: { cardsByEvent, malformed, promptTypeSupport: 'supported', backupMtimeByScope: {} },
    commands: { cards: [], malformed: [], paletteVisibleCount: 0 },
    agents: { cards: [], malformed: [] },
  } as unknown as Parameters<typeof evaluateParseErrors>[0];
}

const FOLDER = '/proj/.claude/settings.local.json';
const BROKEN = '/home/u/.claude/settings.json';

describe('evaluateParseErrors — hook unreadable-file records (verify21 신규-A)', () => {
  it('a folder record → notAFile, its file, and the translated message key (no English reason)', () => {
    const [issue] = evaluateParseErrors(bundleWith([
      { scope: 'local', absoluteFile: FOLDER, projectSlug: 'p', reason: 'not a file', notAFile: true },
    ]));
    expect(issue).toMatchObject({
      ruleId: 'parse/yaml-json-error',
      cardDomain: 'hook',
      cardScope: 'local',
      cardName: 'settings.local.json',
      file: FOLDER,
      notAFile: true,
      messageI18nKey: 'harness.tools.lint.rule.parseYamlJsonError.notAFile',
    });
    expect(issue.messageI18nVars).toBeUndefined();
  });

  it('a JSON parse failure → its file only; the message and reason stay as they were', () => {
    const [issue] = evaluateParseErrors(bundleWith([
      { scope: 'user', absoluteFile: BROKEN, reason: 'failed to parse JSON' },
    ]));
    expect(issue).toMatchObject({
      cardName: 'settings.json',
      file: BROKEN,
      messageI18nKey: 'harness.tools.lint.rule.parseYamlJsonError.message',
      messageI18nVars: { reason: 'failed to parse JSON' },
    });
    expect(issue.notAFile).toBeUndefined();
  });

  it('two broken hook files → two issues, each naming its own file', () => {
    const issues = evaluateParseErrors(bundleWith([
      { scope: 'local', absoluteFile: FOLDER, reason: 'not a file', notAFile: true },
      { scope: 'user', absoluteFile: BROKEN, reason: 'failed to parse JSON' },
    ]));
    expect(issues.map((i) => i.file)).toEqual([FOLDER, BROKEN]);
    expect(new Set(issues.map((i) => i.cardName)).size).toBe(2);
  });
});
