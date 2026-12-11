/**
 * RU-11.3 v2 #21 — Story 30.1 AC4.e: a card whose file git leaves out (a local
 * card, or a project file judged local / ignored) and whose entry holds a secret
 * shows a lock with the tooltip; a shared verdict, a user card, or no secret
 * shows none.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ShareScope } from '@hammoc/shared';

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) };
});
vi.mock('../../../../hooks/useShareBadge', () => ({ useShareBadge: () => undefined }));

import { CardShareBadge } from '../CardShareBadge';

const TOOLTIP = 'harness.tools.secretOnShared.localBadgeLockTooltip';

function renderBadge(props: { scope: 'project' | 'local' | 'user'; verdict?: ShareScope; hasSecret?: boolean }) {
  render(
    <CardShareBadge
      projectSlug="slug"
      scope={props.scope}
      relativePath={props.scope === 'project' ? '.claude/settings.json' : null}
      forcedScope={props.verdict}
      hasSecret={props.hasSecret}
    />,
  );
}

describe('RU-11.3 v2 #21 — the AC4.e lock', () => {
  it.each([
    ['a local (this PC) card', { scope: 'local' as const }],
    ['a project file judged local', { scope: 'project' as const, verdict: 'local' as const }],
    ['a project file fully ignored (Mode B)', { scope: 'project' as const, verdict: 'fullyIgnored' as const }],
  ])('%s with a secret: lock + tooltip on hover and focus', (_name, p) => {
    renderBadge({ ...p, hasSecret: true });
    const lock = screen.getByTestId('card-secret-lock');
    expect(lock).toHaveAttribute('title', TOOLTIP);
    expect(lock).toHaveAttribute('aria-label', TOOLTIP);
    expect(lock).toHaveAttribute('tabindex', '0');
  });

  it.each([
    ['no secret on a local card', { scope: 'local' as const }],
    ['a shared project file', { scope: 'project' as const, verdict: 'shared' as const, hasSecret: true }],
    ['a user card', { scope: 'user' as const, hasSecret: true }],
  ])('%s: no lock', (_name, p) => {
    renderBadge(p);
    expect(screen.queryByTestId('card-secret-lock')).toBeNull();
  });
});
