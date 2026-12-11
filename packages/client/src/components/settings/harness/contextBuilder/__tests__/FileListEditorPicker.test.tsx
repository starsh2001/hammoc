// @vitest-environment jsdom
/**
 * RU-11.2 v2 #20: the reference-file picker of the context builder takes files only — a folder
 * injects nothing at session start, so clicking one opens it instead of selecting it.
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../../../../services/api/fileSystem', () => ({
  fileSystemApi: {
    listDirectory: vi.fn().mockImplementation((_slug: string, dir: string) =>
      Promise.resolve(
        dir === '.'
          ? { path: '.', entries: [{ name: 'docs', type: 'directory' }, { name: 'README.md', type: 'file' }] }
          : { path: dir, entries: [{ name: 'guide.md', type: 'file' }] },
      ),
    ),
  },
}));

import { FileListEditor } from '../FileListEditor';

describe('FileListEditor reference-file picker', () => {
  it('does not accept a folder, and adds a file', async () => {
    const onAdd = vi.fn();
    render(<FileListEditor projectSlug="slug" files={[]} sizes={new Map()} onAdd={onAdd} onRemove={vi.fn()} />);
    fireEvent.click(screen.getByTestId('context-builder-file-add'));
    fireEvent.click(await screen.findByTestId('bmad-path-picker-entry-docs'));
    expect(screen.getByTestId('bmad-path-picker-confirm')).toBeDisabled();
    fireEvent.click(await screen.findByTestId('bmad-path-picker-entry-docs/guide.md'));
    expect(screen.getByTestId('bmad-path-picker-confirm')).not.toBeDisabled();
    fireEvent.click(screen.getByTestId('bmad-path-picker-confirm'));
    expect(onAdd).toHaveBeenCalledWith('docs/guide.md');
  });
});
