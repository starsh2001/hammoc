/**
 * RU-10.1.2 v2 verify29 new-A regression tests — the directory copy's per-file rename
 * follows the shared command path rules: `.md` is added once (any case), and a refused
 * path shows its reason under the field with "Continue" disabled, so the request never
 * reaches the server schema's English refusals.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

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

import { CommandDirectoryCopyDialog } from '../CommandDirectoryCopyDialog';

const CONFLICT = 'dirx/a.md';

function setup() {
  const onSubmit = vi.fn();
  render(
    <CommandDirectoryCopyDialog
      sourceDir="dirx"
      sourceScope="project"
      targetScope="user"
      fileCount={2}
      conflicts={[CONFLICT, 'dirx/b.md']}
      onSubmit={onSubmit}
      onClose={vi.fn()}
    />,
  );
  fireEvent.change(screen.getByTestId(`decision-${CONFLICT}`), { target: { value: 'rename' } });
  const typeRename = (value: string) =>
    fireEvent.change(screen.getByTestId(`rename-path-${CONFLICT}`), { target: { value } });
  const submit = () => screen.getByRole('button', { name: 'harness.command.copy.conflict.submit' });
  return { onSubmit, typeRename, submit };
}

describe('CommandDirectoryCopyDialog — per-file rename path rules (verify29 new-A)', () => {
  it.each([
    ['dirx/a2', 'dirx/a2.md'],
    ['dirx/a2.MD', 'dirx/a2.md'],
    ['  dirx/a2.md  ', 'dirx/a2.md'],
  ])('sends %j as %j', (input, sent) => {
    const { onSubmit, typeRename, submit } = setup();
    typeRename(input);
    expect(screen.queryByTestId(`rename-error-${CONFLICT}`)).toBeNull();
    fireEvent.click(submit());
    expect(onSubmit).toHaveBeenCalledWith(
      'per-file',
      { [CONFLICT]: 'rename', 'dirx/b.md': 'overwrite' },
      { [CONFLICT]: sent },
    );
  });

  it.each([
    ['', 'fileNameRequired'],
    ['dirx/a2.', 'trailingSpace'],
    ['dirx/a:2', 'reservedChars'],
    ['dirx/../a2', 'invalidSegment'],
  ])('refuses %j with its reason and does not submit', (input, reason) => {
    const { onSubmit, typeRename, submit } = setup();
    typeRename(input);
    expect(screen.getByTestId(`rename-error-${CONFLICT}`).textContent).toBe(
      `harness.command.create.errors.${reason}`,
    );
    expect(submit()).toBeDisabled();
    fireEvent.click(submit());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('a refused rename does not hold back an all-files strategy', () => {
    const { onSubmit, typeRename, submit } = setup();
    typeRename('dirx/a:2');
    fireEvent.click(screen.getByRole('radio', { name: 'harness.command.copy.directory.skipAll' }));
    expect(submit()).not.toBeDisabled();
    fireEvent.click(submit());
    expect(onSubmit).toHaveBeenCalledWith('skip-all');
  });
});
