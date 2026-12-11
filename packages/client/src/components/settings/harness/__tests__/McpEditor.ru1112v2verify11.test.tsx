/**
 * RU-11.1.2 v2 verify11 (#25 branch · new-A) — the boxes that print an MCP server name
 * (editor, its delete confirm, the copy conflict dialog) sit as `w-full max-w-* mx-4`
 * children of a centring flex row. Without `min-w-0` a flex child never shrinks below its
 * min-content width, and an unbreakable long name pushes that up to 100% of the screen, so
 * on a phone the box loses its 16px side margins. jsdom has no layout — the class is the
 * contract here; the real width is checked by the integration layout sweep (Z-06-18, Z-04-27).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import type { HarnessMcpCard, HarnessMcpReadResponse } from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) =>
        opts && typeof opts === 'object' && opts.defaultValue ? String(opts.defaultValue) : key,
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, onChange }: { value: string; onChange?: (v: string) => void }) => (
    <textarea data-testid="cm-mock" value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));

vi.mock('@codemirror/lang-json', () => ({
  json: () => ({ extension: 'json-mock' }),
}));

vi.mock('../../../../services/api/harnessMcpsApi', () => ({
  listMcps: vi.fn(),
  copyMcp: vi.fn(),
  readMcp: vi.fn(),
  updateMcp: vi.fn(),
  deleteMcp: vi.fn(),
}));

vi.mock('../../../../services/secretOnSharedRouter', () => ({
  getActionLabelKey: () => 'harness.tools.secretOnShared.action.routeToLocalMcp',
  routeToLocal: vi.fn(),
  appendGitignorePattern: vi.fn(),
  describeSiblingNotIgnorable: () => ({ key: 'k', params: {} }),
  REQUIRED_LOCAL_PATTERN: '**/.claude/**/*.local.*',
}));

import { listMcps, readMcp } from '../../../../services/api/harnessMcpsApi';
import { useHarnessMcpStore } from '../../../../stores/harnessMcpStore';
import { McpEditor } from '../McpEditor';
import { McpCopyConflictDialog } from '../McpCopyConflictDialog';

const LONG_NAME = `zmcp-1-${'x'.repeat(60)}`;

function card(): HarnessMcpCard {
  return {
    name: LONG_NAME,
    activeType: 'stdio',
    enabled: true,
    activeScope: 'project',
    sources: [{
      scope: 'project',
      projectSlug: 'slug',
      absoluteFile: '/p/.mcp.json',
      sourceFileKind: 'mcp.json',
      config: { command: 'echo' },
      mtime: 'm1',
      version: 'v1',
      disabledByBackup: false,
    }],
  };
}

function readOf(): HarnessMcpReadResponse {
  return {
    source: { scope: 'project', projectSlug: 'slug', absoluteFile: '/p/.mcp.json', sourceFileKind: 'mcp.json' },
    config: { command: 'echo' },
    raw: JSON.stringify({ command: 'echo' }, null, 2),
    mtime: 'm1',
    version: 'v1',
    disabledByBackup: false,
  };
}

async function openEditor() {
  vi.mocked(readMcp).mockResolvedValue(readOf());
  await act(async () => {
    render(<McpEditor card={card()} projectSlug="slug" onClose={vi.fn()} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByText('harness.mcp.editor.type');
}

describe('MCP boxes keep their side margins with a long server name — RU-11.1.2 v2 verify11', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessMcpStore.getState().reset();
    vi.mocked(listMcps).mockResolvedValue({ cards: [], malformed: [], userFileKind: 'claude.json', disableStrategy: 'backup' });
  });

  it('the editor box can shrink below its title width (new-A)', async () => {
    await openEditor();
    const box = screen.getByRole('dialog', { name: LONG_NAME });
    expect(box).toHaveClass('w-full', 'mx-4', 'min-w-0');
  });

  it('the delete confirm box can shrink below the name in its message (#25 branch)', async () => {
    await openEditor();
    fireEvent.click(screen.getByTestId('mcp-editor-delete'));
    expect(screen.getByTestId('editor-delete-confirm')).toHaveClass('w-full', 'mx-4', 'min-w-0');
  });

  it('the copy conflict box can shrink below the name in its intro (new-A)', () => {
    render(
      <McpCopyConflictDialog defaultName={LONG_NAME} targetScope="project" onSubmit={vi.fn()} onClose={vi.fn()} />,
    );
    const box = screen.getByRole('dialog', { name: 'harness.mcp.copy.conflict.title' });
    expect(box).toHaveClass('w-full', 'mx-4', 'min-w-0');
  });
});
