/**
 * RU-11.1.1 v2 regression tests — SkillEditor: Raw shows the file as the server holds
 * it, other frontmatter keys and multi-line values included (#2 #15), Form shows what
 * the server parses from Raw (#16), the expansion overlay saves under the latest mtime
 * (#4), a save waits for the one in flight (#6), a refused Raw save reloads the file so
 * later saves are not refused forever (#7), closing sends the waiting save (#10), a
 * bundle save answer updates only its own file (#18) and each bundle file keeps its own
 * waiting save (#19). A save typed before a STALE reload — SKILL.md or a bundle file — is
 * not sent over the outside change that reload put on screen (verify new-1).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import type {
  HarnessSkillCard,
  HarnessSkillReadResponse,
  HarnessSkillBundleEntry,
} from '@hammoc/shared';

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

vi.mock('@codemirror/lang-markdown', () => ({
  markdown: () => ({ extension: 'markdown-mock' }),
}));

vi.mock('../../../../services/api/harnessSkillsApi', () => ({
  listSkills: vi.fn().mockResolvedValue({ cards: [], malformed: [] }),
  copySkill: vi.fn(),
  readSkill: vi.fn(),
  updateSkill: vi.fn(),
  readBundleFile: vi.fn(),
  writeBundleFile: vi.fn(),
}));

import {
  readSkill,
  updateSkill,
  readBundleFile,
  writeBundleFile,
} from '../../../../services/api/harnessSkillsApi';
import { ApiError } from '../../../../services/api/client';
import { useTextExpansionStore } from '../../../../stores/textExpansionStore';
import { SkillEditor } from '../SkillEditor';

const mockedRead = vi.mocked(readSkill);
const mockedUpdate = vi.mocked(updateSkill);
const mockedReadBundle = vi.mocked(readBundleFile);
const mockedWriteBundle = vi.mocked(writeBundleFile);

const card: HarnessSkillCard = {
  name: 'demo',
  description: 'demo desc',
  sources: [{
    scope: 'user',
    absoluteRoot: '/u/skills/demo',
    frontmatter: { name: 'demo', description: 'demo desc' },
    skillMdMtime: 'm0',
  }],
  activeScope: 'user',
};

function entry(relativePath: string): HarnessSkillBundleEntry {
  return { relativePath, isBinary: false, isTruncated: false, size: 1, mtime: 'x' };
}

function readOf(overrides: Partial<HarnessSkillReadResponse> = {}): HarnessSkillReadResponse {
  return {
    source: { scope: 'user', absoluteRoot: '/u/skills/demo' },
    frontmatter: { name: 'demo', description: 'demo desc' },
    body: 'body0',
    raw: '---\nname: demo\ndescription: demo desc\nallowed-tools: Bash(git:*)\n---\nbody0',
    bundleCounts: { references: 2, examples: 0, scripts: 0, assets: 0 },
    skillMdMtime: 'm0',
    bundleEntries: [entry('references/a.md'), entry('references/b.md')],
    truncatedAtDepth: false,
    ...overrides,
  };
}

const saved = (mtime: string) => ({ success: true as const, mtime });

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function openEditor() {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<SkillEditor card={card} projectSlug="slug" onClose={() => {}} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByLabelText('harness.skill.editor.frontmatter.description');
  return view;
}

const description = () => screen.getByLabelText('harness.skill.editor.frontmatter.description');
const editors = () => screen.getAllByTestId('cm-mock') as HTMLTextAreaElement[];
const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

describe('SkillEditor — RU-11.1.1 v2', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedRead.mockResolvedValue(readOf());
    useTextExpansionStore.getState().close();
  });

  it('#2: Raw keeps the frontmatter keys the form does not edit', async () => {
    await openEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Raw' }));
    await waitFor(() => expect(editors()[0].value).toContain('allowed-tools: Bash(git:*)'));
  });

  it('#15: after a two-line description, Raw shows the file the server wrote', async () => {
    await openEditor();
    mockedUpdate.mockResolvedValue(saved('m1'));
    fireEvent.change(description(), { target: { value: 'line1\nline2' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    const serverRaw = '---\nname: demo\ndescription: |-\n  line1\n  line2\nallowed-tools: Bash(git:*)\n---\nbody0';
    mockedRead.mockResolvedValue(readOf({ raw: serverRaw, skillMdMtime: 'm1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Raw' }));
    await waitFor(() => expect(editors()[0].value).toBe(serverRaw));
  });

  it('#16: Form shows a block-scalar description as the server parses it', async () => {
    await openEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Raw' }));
    await waitFor(() => expect(editors()).toHaveLength(1));
    mockedUpdate.mockResolvedValue(saved('m1'));
    const raw = '---\nname: demo\ndescription: |\n  Block text\n---\nbody0';
    fireEvent.change(editors()[0], { target: { value: raw } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    mockedRead.mockResolvedValue(readOf({ raw, frontmatter: { name: 'demo', description: 'Block text\n' }, skillMdMtime: 'm1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Form' }));
    await waitFor(() => expect((description() as HTMLTextAreaElement).value).toBe('Block text\n'));
  });

  it('#4: the expansion overlay keeps saving under the latest mtime', async () => {
    await openEditor();
    mockedUpdate.mockResolvedValueOnce(saved('m1')).mockResolvedValueOnce(saved('m2'));
    fireEvent.click(screen.getByTestId('skill-body-expand'));
    act(() => useTextExpansionStore.getState().setContent('long body'));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    act(() => useTextExpansionStore.getState().setContent('long body, more'));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[1][2]).toMatchObject({ body: 'long body, more', expectedMtime: 'm1' });
  });

  it('#6: an edit typed while a save is in flight goes out after it, under its mtime', async () => {
    await openEditor();
    const first = deferred<ReturnType<typeof saved>>();
    mockedUpdate.mockReturnValueOnce(first.promise).mockResolvedValueOnce(saved('m2'));
    fireEvent.change(description(), { target: { value: 'd1' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    fireEvent.change(description(), { target: { value: 'd12' } });
    await pause(450);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    await act(async () => { first.resolve(saved('m1')); });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    expect(mockedUpdate.mock.calls[1][2]).toMatchObject({
      frontmatter: { description: 'd12' },
      expectedMtime: 'm1',
    });
    // The typed text stays — no reload from disk over it.
    expect((description() as HTMLTextAreaElement).value).toBe('d12');
  });

  it('#7: a refused Raw save reloads the file, and the next save names its mtime', async () => {
    await openEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Raw' }));
    await waitFor(() => expect(editors()).toHaveLength(1));
    mockedUpdate.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale'));
    mockedRead.mockResolvedValue(readOf({ raw: '---\nname: demo\ndescription: outside\n---\nb', skillMdMtime: 'm9' }));
    fireEvent.change(editors()[0], { target: { value: '---\nname: demo\ndescription: mine\n---\nb' } });
    await waitFor(() => expect(editors()[0].value).toContain('outside'), { timeout: 1500 });
    mockedUpdate.mockResolvedValue(saved('m10'));
    fireEvent.change(editors()[0], { target: { value: '---\nname: demo\ndescription: again\n---\nb' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[1][2]).toMatchObject({ expectedMtime: 'm9' });
  });

  it('#10: closing right after typing still saves the edit', async () => {
    const view = await openEditor();
    mockedUpdate.mockResolvedValue(saved('m1'));
    fireEvent.change(description(), { target: { value: 'last words' } });
    view.unmount();
    await pause(450);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    expect(mockedUpdate.mock.calls[0][2]).toMatchObject({ frontmatter: { description: 'last words' } });
  });

  it('#18: a bundle save answering after another file opened does not take over that file\'s mtime', async () => {
    await openEditor();
    mockedReadBundle.mockImplementation(async (_name, rel) => ({
      relativePath: rel,
      content: `content of ${rel}`,
      mtime: rel.endsWith('a.md') ? 'a1' : 'b1',
      isBinary: false,
    }) as never);
    fireEvent.click(screen.getByText('references/a.md'));
    await waitFor(() => expect(editors()[1].value).toBe('content of references/a.md'));
    const writeA = deferred<{ success: true; mtime: string }>();
    mockedWriteBundle.mockReturnValueOnce(writeA.promise as never).mockResolvedValueOnce({ success: true, mtime: 'b2' } as never);
    fireEvent.change(editors()[1], { target: { value: 'A edit' } });
    await waitFor(() => expect(mockedWriteBundle).toHaveBeenCalledTimes(1), { timeout: 1500 });
    fireEvent.click(screen.getByText('references/b.md'));
    await act(async () => { writeA.resolve({ success: true, mtime: 'a2' }); });
    await waitFor(() => expect(editors()[1].value).toBe('content of references/b.md'));
    fireEvent.change(editors()[1], { target: { value: 'B edit' } });
    await waitFor(() => expect(mockedWriteBundle).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(mockedWriteBundle.mock.calls[1][1]).toBe('references/b.md');
    expect(mockedWriteBundle.mock.calls[1][3]).toMatchObject({ content: 'B edit', expectedMtime: 'b1' });
  });

  it('#19: editing another bundle file within the debounce keeps the first file\'s save', async () => {
    await openEditor();
    mockedReadBundle.mockImplementation(async (_name, rel) => ({
      relativePath: rel,
      content: `content of ${rel}`,
      mtime: 'x1',
      isBinary: false,
    }) as never);
    mockedWriteBundle.mockResolvedValue({ success: true, mtime: 'x2' } as never);
    fireEvent.click(screen.getByText('references/a.md'));
    await waitFor(() => expect(editors()[1].value).toBe('content of references/a.md'));
    fireEvent.change(editors()[1], { target: { value: 'A edit' } });
    fireEvent.click(screen.getByText('references/b.md'));
    await waitFor(() => expect(editors()[1]?.value).toBe('content of references/b.md'));
    fireEvent.change(editors()[1], { target: { value: 'B edit' } });
    await waitFor(() => expect(mockedWriteBundle).toHaveBeenCalledTimes(2), { timeout: 1500 });
    const written = mockedWriteBundle.mock.calls.map((c) => [c[1], (c[3] as { content: string }).content]);
    expect(written).toEqual(expect.arrayContaining([
      ['references/a.md', 'A edit'],
      ['references/b.md', 'B edit'],
    ]));
  });

  it('verify new-1: a save typed before a STALE reload does not overwrite the outside change it shows', async () => {
    await openEditor();
    const first = deferred<ReturnType<typeof saved>>();
    mockedUpdate.mockReturnValueOnce(first.promise);
    fireEvent.change(description(), { target: { value: 'd1' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    fireEvent.change(description(), { target: { value: 'd12' } });
    await pause(450);
    mockedRead.mockResolvedValue(readOf({ body: 'outside body', skillMdMtime: 'm9' }));
    await act(async () => {
      first.reject(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale'));
    });
    await waitFor(() => expect(editors()[0].value).toBe('outside body'));
    await pause(450);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    // An edit typed on the reloaded text is saved under the reloaded generation.
    mockedUpdate.mockResolvedValue(saved('m10'));
    fireEvent.change(description(), { target: { value: 'd3' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[1][2]).toMatchObject({
      frontmatter: { description: 'd3' },
      body: 'outside body',
      expectedMtime: 'm9',
    });
  });

  it('verify new-1: a bundle save typed before a STALE reload does not overwrite the outside change', async () => {
    await openEditor();
    let onDisk = { content: 'content of a', mtime: 'a1' };
    mockedReadBundle.mockImplementation(async (_name, rel) => ({ relativePath: rel, ...onDisk, isBinary: false }) as never);
    fireEvent.click(screen.getByText('references/a.md'));
    await waitFor(() => expect(editors()[1].value).toBe('content of a'));
    const writeA = deferred<unknown>();
    mockedWriteBundle.mockReturnValueOnce(writeA.promise as never);
    fireEvent.change(editors()[1], { target: { value: 'A1' } });
    await waitFor(() => expect(mockedWriteBundle).toHaveBeenCalledTimes(1), { timeout: 1500 });
    fireEvent.change(editors()[1], { target: { value: 'A12' } });
    await pause(450);
    onDisk = { content: 'outside a', mtime: 'a9' };
    await act(async () => { writeA.reject(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale')); });
    await waitFor(() => expect(editors()[1].value).toBe('outside a'));
    await pause(450);
    expect(mockedWriteBundle).toHaveBeenCalledTimes(1);
  });
});
