/**
 * RU-10.2.1 v2 verify12 (verdict #20 residual): a plugin-scope lint issue is
 * pinned only onto its own plugin's card. Several plugins can each ship a card
 * of the same name; matching on domain + name + scope alone put one plugin's
 * duplicate warning onto another (innocent) plugin's card too.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { LintIssue } from '@hammoc/shared';
import { issueMatchesCard } from '../harnessLintStore';
import { LintIssueList } from '../../components/settings/harness/LintIssueList';

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key,
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

function pluginIssue(pluginKey: string): LintIssue {
  return {
    ruleId: 'naming/duplicate-across-sources',
    severity: 'warn',
    cardScope: 'plugin',
    cardName: 'reviewer',
    cardDomain: 'agent',
    pluginKey,
    location: { kind: 'path', path: ['name'] },
    messageI18nKey: 'harness.tools.lint.rule.namingDuplicate.message',
  };
}

describe('RU-10.2.1 v2 #20 residual — plugin issues stay on their own plugin card', () => {
  it('does not match a same-name card of another plugin', () => {
    expect(issueMatchesCard(pluginIssue('review-kit@mkt'), 'agent', 'reviewer', 'plugin', 'qa-kit@mkt')).toBe(false);
  });

  it('matches the card of its own plugin', () => {
    expect(issueMatchesCard(pluginIssue('review-kit@mkt'), 'agent', 'reviewer', 'plugin', 'review-kit@mkt')).toBe(true);
  });

  it('leaves non-plugin cards and scope-merged cards as before', () => {
    const projectIssue: LintIssue = { ...pluginIssue('x'), cardScope: 'project', pluginKey: undefined };
    expect(issueMatchesCard(projectIssue, 'agent', 'reviewer', 'project')).toBe(true);
    // Skill / MCP cards merge every source under one name and pass no scope.
    expect(issueMatchesCard({ ...pluginIssue('a@m'), cardDomain: 'skill' }, 'skill', 'reviewer')).toBe(true);
  });

  it('the issue list row names the plugin the issue belongs to', () => {
    render(<LintIssueList issues={[pluginIssue('review-kit@mkt')]} onActivate={() => {}} />);
    expect(screen.getByTestId('lint-issue-row').textContent).toContain('reviewer (review-kit@mkt)');
  });
});
