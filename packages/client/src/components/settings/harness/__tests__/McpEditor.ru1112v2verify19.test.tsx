/**
 * RU-11.1.2 v2 #43 (verify19 신규-C) — McpEditor: "+ Add" on an environment variable / header
 * name that already has a row says so and marks that row instead of doing nothing; the existing
 * value is kept. Names are compared and stored without surrounding spaces, so " TOKEN " is the
 * same name as "TOKEN" and a new name is added trimmed.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import type { HarnessMcpCard, HarnessMcpReadResponse } from '@hammoc/shared';
import en from '../../../../locales/en/settings.json';
import ko from '../../../../locales/ko/settings.json';
import ja from '../../../../locales/ja/settings.json';
import zhCN from '../../../../locales/zh-CN/settings.json';
import es from '../../../../locales/es/settings.json';
import pt from '../../../../locales/pt/settings.json';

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
  default: ({ value }: { value: string }) => <textarea data-testid="cm-mock" value={value} readOnly />,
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

import { listMcps, readMcp } from '../../../../services/api/harnessMcpsApi';
import { useHarnessMcpStore } from '../../../../stores/harnessMcpStore';
import { McpEditor } from '../McpEditor';

const config = { command: 'echo', env: { TOKEN: '${TOKEN}' } };

function card(): HarnessMcpCard {
  return {
    name: 'gh',
    activeType: 'stdio',
    enabled: true,
    activeScope: 'project',
    sources: [{
      scope: 'project',
      projectSlug: 'slug',
      absoluteFile: '/p/.mcp.json',
      sourceFileKind: 'mcp.json',
      config,
      mtime: 'm1',
      version: 'v1',
      disabledByBackup: false,
    }],
  };
}

function readOf(): HarnessMcpReadResponse {
  return {
    source: { scope: 'project', projectSlug: 'slug', absoluteFile: '/p/.mcp.json', sourceFileKind: 'mcp.json' },
    config,
    raw: JSON.stringify(config, null, 2),
    mtime: 'm1',
    version: 'v1',
    disabledByBackup: false,
  };
}

async function renderEditor() {
  vi.mocked(readMcp).mockResolvedValue(readOf());
  await act(async () => {
    render(<McpEditor card={card()} projectSlug="slug" onClose={vi.fn()} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByTestId('mcp-editor-env-add');
}

const keyInput = () => screen.getByPlaceholderText('Key');
const valueInput = () => screen.getByPlaceholderText('Value');
const add = (name: string, value: string) => {
  fireEvent.change(keyInput(), { target: { value: name } });
  fireEvent.change(valueInput(), { target: { value } });
  fireEvent.click(screen.getByTestId('mcp-editor-env-add'));
};
const existingRow = (name: string) => screen.getAllByDisplayValue(name).find((el) => (el as HTMLInputElement).disabled);
/** The existing rows' name inputs (disabled — a row's name is not edited in place). */
const rowNames = () => screen.getAllByRole('textbox').filter((el) => (el as HTMLInputElement).disabled)
  .map((el) => (el as HTMLInputElement).value);

describe('McpEditor — RU-11.1.2 v2 #43 (verify19): adding a name that already has a row', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessMcpStore.getState().reset();
    vi.mocked(listMcps).mockResolvedValue({ cards: [], malformed: [], userFileKind: 'claude.json', disableStrategy: 'backup' });
  });

  it('says the name exists, marks its row, keeps the value and the draft; editing the name clears it', async () => {
    await renderEditor();
    add('TOKEN', 'other');

    expect(screen.getByTestId('mcp-editor-env-duplicate')).toHaveTextContent('harness.mcp.editor.duplicateKey');
    expect(existingRow('TOKEN')).toHaveAttribute('data-duplicate', 'true');
    expect(rowNames()).toEqual(['TOKEN']);
    expect(screen.getByDisplayValue('${TOKEN}')).toBeInTheDocument();
    expect(keyInput()).toHaveValue('TOKEN');

    fireEvent.change(keyInput(), { target: { value: 'TOKEN2' } });
    expect(screen.queryByTestId('mcp-editor-env-duplicate')).toBeNull();
    fireEvent.click(screen.getByTestId('mcp-editor-env-add'));
    expect(rowNames()).toEqual(['TOKEN', 'TOKEN2']);
  });

  it('compares and stores the name without surrounding spaces', async () => {
    await renderEditor();
    add(' TOKEN ', 'other');
    expect(screen.getByTestId('mcp-editor-env-duplicate')).toBeInTheDocument();
    expect(rowNames()).toEqual(['TOKEN']);

    add('  MODE  ', 'x');
    expect(screen.queryByTestId('mcp-editor-env-duplicate')).toBeNull();
    expect(rowNames()).toEqual(['TOKEN', 'MODE']);
  });

  it('all six languages carry the "name already exists" text', () => {
    for (const bundle of [en, ko, ja, zhCN, es, pt]) {
      expect(bundle.harness.mcp.editor.duplicateKey).toContain('{{key}}');
    }
  });
});
