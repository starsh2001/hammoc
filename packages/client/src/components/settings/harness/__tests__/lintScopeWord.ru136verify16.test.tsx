/**
 * RU-13.6 verify16 신규-A — the "duplicate name within a scope" lint message names the scope by
 * its badge word ("전역" / "Global" / "グローバル"), not the raw scope id `user` the server sends,
 * in both the detail list and the card marker. Rendered with the real translations.
 */

import { afterAll, afterEach, describe, it, expect } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { LintIssue } from '@hammoc/shared';
import i18n from '../../../../i18n';
import { LintIssueList } from '../LintIssueList';
import { LintMarker } from '../LintMarker';

const duplicate: LintIssue = {
  ruleId: 'naming/duplicate-across-sources',
  severity: 'warn',
  cardScope: 'user',
  cardName: 'foo',
  cardDomain: 'skill',
  location: { kind: 'path', path: ['name'] },
  messageI18nKey: 'harness.tools.lint.rule.namingDuplicate.message',
  messageI18nVars: { name: 'foo', scope: 'user' },
};

afterEach(cleanup);
afterAll(() => i18n.changeLanguage('ko'));

describe.each(['ko', 'en', 'ja'])('verify16 신규-A — duplicate-name lint scope word (%s)', (lng) => {
  it('detail list', async () => {
    await i18n.changeLanguage(lng);
    render(<LintIssueList issues={[duplicate]} onActivate={() => {}} />);
    const text = screen.getByTestId('lint-issue-row').textContent ?? '';
    expect(text).toContain(i18n.t('settings:harness.skill.scopeBadge.user'));
    expect(text).not.toMatch(/\buser\b/);
  });

  it('card marker', async () => {
    await i18n.changeLanguage(lng);
    render(<LintMarker issues={[duplicate]} onActivate={() => {}} />);
    const label = screen.getByTestId('lint-marker-warn').getAttribute('aria-label') ?? '';
    expect(label).toContain(i18n.t('settings:harness.skill.scopeBadge.user'));
    expect(label).not.toMatch(/\buser\b/);
  });
});
