/**
 * RU-11.1.1 v2 verify16 regression test — CopySecretConfirmDialog: the detected-line list uses
 * `overflow-wrap: anywhere`, so an unbreakable token line no longer sets the list's min-content
 * width and pins the flex panel at full width with its side margins pushed off a phone screen
 * (new-E). The lines are sentences, so the list must not use `break-all`, which would split
 * words mid-word and override the Korean keep-all rule (RU-13.2 v2 #20, verify34 #38).
 * jsdom computes no layout, so the class is what can be checked here; the width itself is
 * checked by integration scenario Z-06-14.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) =>
        opts && typeof opts.defaultValue === 'string' ? opts.defaultValue : key,
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

import { CopySecretConfirmDialog } from '../CopySecretConfirmDialog';

const TOKEN_LINE = `export TOKEN=sk-ant-api03-${'x'.repeat(80)}`;

describe('CopySecretConfirmDialog — RU-11.1.1 v2 verify16', () => {
  it('new-E: the detected-line list breaks long tokens anywhere', () => {
    render(
      <CopySecretConfirmDialog
        domain="command"
        lines={[{ line: 2, snippet: TOKEN_LINE }]}
        onConfirm={() => {}}
        onClose={() => {}}
      />,
    );
    const item = screen.getByText((text) => text.includes(TOKEN_LINE));
    const list = item.closest('ul')!;
    const classes = list.className.split(/\s+/);
    expect(classes).toContain('[overflow-wrap:anywhere]');
    expect(classes).not.toContain('break-all');
  });
});
