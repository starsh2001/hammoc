/**
 * RU-11.1.1 v2 regression tests — CommandEditor: a form save carries the value just
 * typed (#1), Form↔Raw show the file as saved (#3), the expansion overlay saves under
 * the latest mtime (#4), a save waits for the one in flight and names its mtime (#6),
 * "Overwrite" in Form also writes the body (#8), frontmatter and body saves do not
 * cancel each other (#9), the editor re-joins the harness rooms after a reconnect (#14)
 * and takes the file written by the env-ref replacement (#17); while a secret refusal is
 * unresolved its dialog holds every later edit and its replacement writes them all — an
 * edit held back by the refusal (verify new-2), one typed while the replacement is in
 * flight (verify2 new-A), one refused again on the way (verify3 new-B), one already
 * queued behind the refused save (verify4 new-C) — and a cancel leaves them waiting for
 * the next save; an edit typed after Overwrite is saved after it, not by a save queued
 * before the click (verify5 new-D). One save is one request carrying every dirty part of
 * the screen, so a save already out when Reload or Overwrite is clicked leaves nothing
 * behind to write over them (verify6 new-E).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import type { HarnessCommandCard, HarnessCommandReadResponse } from '@hammoc/shared';

const { socketEmit, socketHandlers } = vi.hoisted(() => ({
  socketEmit: vi.fn(),
  socketHandlers: new Map<string, (payload: unknown) => void>(),
}));

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({
    connected: true,
    emit: socketEmit,
    on: (event: string, handler: (payload: unknown) => void) => socketHandlers.set(event, handler),
    off: vi.fn(),
  }),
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

vi.mock('@codemirror/lang-markdown', () => ({
  markdown: () => ({ extension: 'markdown-mock' }),
}));

vi.mock('../commandTokenHighlight', () => ({
  commandTokenHighlightExtension: { extension: 'token-highlight-mock' },
}));

vi.mock('../../../../services/api/harnessCommandsApi', () => ({
  listCommands: vi.fn().mockResolvedValue({ cards: [], malformed: [], paletteVisibleCount: 0 }),
  readCommand: vi.fn(),
  updateCommand: vi.fn(),
  deleteCommand: vi.fn(),
}));

vi.mock('../../../../hooks/useSlashCommands', () => ({
  invalidateSlashCommandsCache: vi.fn(),
  SLASH_COMMANDS_CHANGED_EVENT: 'hammoc:slashCommandsChanged',
}));

vi.mock('../../../../services/secretOnSharedRouter', () => ({
  getActionLabelKey: () => 'harness.tools.secretOnShared.action.replaceWithEnvRefCommand',
  routeToLocal: vi.fn(),
  appendGitignorePattern: vi.fn(),
  REQUIRED_LOCAL_PATTERN: '**/.claude/**/*.local.*',
}));

import { readCommand, updateCommand, deleteCommand } from '../../../../services/api/harnessCommandsApi';
import { routeToLocal } from '../../../../services/secretOnSharedRouter';
import { ApiError } from '../../../../services/api/client';
import { useSecretOnSharedDialogStore } from '../../../../stores/secretOnSharedDialogStore';
import { useTextExpansionStore } from '../../../../stores/textExpansionStore';
import { CommandEditor } from '../CommandEditor';

const mockedRead = vi.mocked(readCommand);
const mockedUpdate = vi.mocked(updateCommand);
const mockedDelete = vi.mocked(deleteCommand);
const mockedRoute = vi.mocked(routeToLocal);

const card: HarnessCommandCard = {
  scope: 'project',
  absoluteFile: '/p/.claude/commands/foo.md',
  projectSlug: 'slug',
  relativePath: 'foo.md',
  slashName: '/foo',
  frontmatter: {},
  tokens: {
    usesPositionalArgs: false,
    usesArgumentsAll: false,
    usesFileRefs: false,
    usesBashExec: false,
    usesPluginRoot: false,
  },
  mtime: 'm0',
  isBmadMirror: false,
};

function readOf(overrides: Partial<HarnessCommandReadResponse> = {}): HarnessCommandReadResponse {
  return {
    source: { scope: 'project', absoluteFile: card.absoluteFile, projectSlug: 'slug', relativePath: 'foo.md', slashName: '/foo' },
    frontmatter: { description: 'd' },
    body: 'body0',
    raw: '---\ndescription: d\n---\nbody0',
    mtime: 'm0',
    isBmadMirror: false,
    ...overrides,
  };
}

function saved(mtime: string) {
  return {
    success: true as const,
    mtime,
    slashName: '/foo',
    tokens: card.tokens,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function openEditor() {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<CommandEditor card={card} projectSlug="slug" onClose={() => {}} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByTestId('cmd-frontmatter-description');
  return view;
}

const bodyEditor = () => screen.getAllByTestId('cm-mock')[0];
const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

describe('CommandEditor — RU-11.1.1 v2', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // A once-value one test left unused must not answer the next test's first save.
    mockedUpdate.mockReset();
    socketHandlers.clear();
    mockedRead.mockResolvedValue(readOf());
    useTextExpansionStore.getState().close();
    useSecretOnSharedDialogStore.getState().close();
  });

  it('#1: a model change is saved with the model just picked', async () => {
    await openEditor();
    mockedUpdate.mockResolvedValue(saved('m1'));
    fireEvent.change(screen.getByTestId('cmd-frontmatter-model'), { target: { value: 'opus' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[0][1]).toMatchObject({ frontmatter: { description: 'd', model: 'opus' } });
  });

  it('#9: a description edit then a body edit within the debounce saves both, in one request', async () => {
    await openEditor();
    mockedUpdate.mockResolvedValue(saved('m1'));
    fireEvent.change(screen.getByTestId('cmd-frontmatter-description'), { target: { value: 'd2' } });
    fireEvent.change(bodyEditor(), { target: { value: 'body1' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    await pause(450);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    expect(mockedUpdate.mock.calls[0][1]).toMatchObject({
      frontmatter: { description: 'd2' }, body: 'body1', expectedMtime: 'm0',
    });
  });

  it('#6: an edit typed while a save is in flight goes out after it, under its mtime', async () => {
    await openEditor();
    const first = deferred<ReturnType<typeof saved>>();
    mockedUpdate.mockReturnValueOnce(first.promise as never).mockResolvedValueOnce(saved('m2'));
    fireEvent.change(bodyEditor(), { target: { value: 'body1' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    fireEvent.change(bodyEditor(), { target: { value: 'body12' } });
    await pause(450);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    await act(async () => { first.resolve(saved('m1')); });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    expect(mockedUpdate.mock.calls[1][1]).toMatchObject({ body: 'body12', expectedMtime: 'm1' });
  });

  it('#4: the expansion overlay keeps saving under the latest mtime', async () => {
    await openEditor();
    mockedUpdate.mockResolvedValueOnce(saved('m1')).mockResolvedValueOnce(saved('m2'));
    fireEvent.click(screen.getByTestId('cmd-body-expand'));
    act(() => useTextExpansionStore.getState().setContent('long body'));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    act(() => useTextExpansionStore.getState().setContent('long body, more'));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[1][1]).toMatchObject({ body: 'long body, more', expectedMtime: 'm1' });
  });

  it('#3: Raw shows the file as saved from Form, not the text first read', async () => {
    await openEditor();
    mockedUpdate.mockResolvedValue(saved('m1'));
    fireEvent.change(bodyEditor(), { target: { value: 'body1' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    mockedRead.mockResolvedValue(readOf({ body: 'body1', raw: '---\ndescription: d\n---\nbody1', mtime: 'm1' }));
    fireEvent.click(screen.getByTestId('cmd-mode-raw'));
    await waitFor(() => expect((bodyEditor() as HTMLTextAreaElement).value).toBe('---\ndescription: d\n---\nbody1'));
  });

  it('#8: Overwrite in Form writes the refused body too', async () => {
    await openEditor();
    mockedUpdate.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale'));
    mockedRead.mockResolvedValue(readOf({ mtime: 'mX' }));
    fireEvent.change(bodyEditor(), { target: { value: 'my body' } });
    const overwrite = await screen.findByRole('button', { name: 'Overwrite' }, { timeout: 1500 });
    mockedUpdate.mockResolvedValueOnce(saved('m2'));
    fireEvent.click(overwrite);
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    expect(mockedUpdate.mock.calls[1][1]).toEqual({ frontmatter: { description: 'd' }, body: 'my body' });
  });

  it('#14: a reconnect joins the harness rooms again and re-checks the file', async () => {
    await openEditor();
    const reads = mockedRead.mock.calls.length;
    socketEmit.mockClear();
    mockedRead.mockResolvedValue(readOf({ mtime: 'mX' }));
    await act(async () => { socketHandlers.get('connect')?.(undefined); });
    expect(socketEmit).toHaveBeenCalledWith('harness:subscribe', { scope: 'project', projectSlug: 'slug' });
    await waitFor(() => expect(mockedRead.mock.calls.length).toBeGreaterThan(reads));
    expect(await screen.findByRole('button', { name: 'Reload' })).toBeInTheDocument();
  });

  it('#17: after the env-ref replacement the editor saves under the replaced file\'s mtime', async () => {
    await openEditor();
    mockedUpdate.mockRejectedValueOnce(new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'secret'));
    fireEvent.change(bodyEditor(), { target: { value: 'token sk-123' } });
    await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull(), { timeout: 1500 });
    mockedRoute.mockResolvedValue({ ok: true });
    mockedRead.mockResolvedValue(readOf({ body: 'token ${TOKEN}', mtime: 'm5' }));
    await act(async () => { useSecretOnSharedDialogStore.getState().payload?.onMoveToLocal(); });
    await waitFor(() => expect((bodyEditor() as HTMLTextAreaElement).value).toBe('token ${TOKEN}'));
    mockedUpdate.mockResolvedValue(saved('m6'));
    fireEvent.change(screen.getByTestId('cmd-frontmatter-description'), { target: { value: 'd2' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[1][1]).toMatchObject({ expectedMtime: 'm5' });
  });

  it('verify new-2: an edit held back by a secret refusal goes out with the env-ref replacement, not erased', async () => {
    await openEditor();
    mockedUpdate.mockRejectedValueOnce(new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'secret'));
    fireEvent.change(screen.getByTestId('cmd-frontmatter-description'), { target: { value: 'd2' } });
    fireEvent.change(bodyEditor(), { target: { value: 'body0 sk-123 + new line' } });
    await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull(), { timeout: 1500 });
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    mockedRoute.mockResolvedValue({ ok: true });
    mockedRead.mockResolvedValue(readOf({ frontmatter: { description: 'd2' }, body: 'body0 ${TOKEN} + new line', mtime: 'm5' }));
    await act(async () => { useSecretOnSharedDialogStore.getState().payload?.onMoveToLocal(); });
    await waitFor(() => expect((bodyEditor() as HTMLTextAreaElement).value).toBe('body0 ${TOKEN} + new line'));
    // The body went out with the replacement, in the same write as the description.
    expect(mockedRoute.mock.calls.map((c) => [c[0].payload.edit, c[0].card.expectedMtime])).toEqual([
      [{ frontmatter: { description: 'd2' }, body: 'body0 sk-123 + new line' }, 'm0'],
    ]);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
  });

  it('verify2 new-A: an edit typed while the env-ref replacement is in flight stays on screen as saved', async () => {
    await openEditor();
    mockedUpdate.mockRejectedValueOnce(new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'secret'));
    fireEvent.change(bodyEditor(), { target: { value: 'token sk-123' } });
    await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull(), { timeout: 1500 });
    const route = deferred<{ ok: true }>();
    mockedRoute.mockResolvedValue({ ok: true });
    mockedRoute.mockReturnValueOnce(route.promise as never);
    mockedRead
      .mockResolvedValueOnce(readOf({ body: 'token ${TOKEN}', mtime: 'm5' }))
      .mockResolvedValue(readOf({ frontmatter: { description: 'typed after' }, body: 'token ${TOKEN}', mtime: 'm6' }));
    await act(async () => { useSecretOnSharedDialogStore.getState().payload?.onMoveToLocal(); });
    // Typed after the dialog closed, and left past the debounce while the replacement is still out.
    fireEvent.change(screen.getByTestId('cmd-frontmatter-description'), { target: { value: 'typed after' } });
    await pause(450);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    await act(async () => { route.resolve({ ok: true }); });
    await waitFor(() => expect(mockedRoute).toHaveBeenCalledTimes(2));
    expect(mockedRoute.mock.calls[1][0]).toMatchObject({
      payload: { edit: { frontmatter: { description: 'typed after' } } },
      card: { expectedMtime: 'm5' },
    });
    await waitFor(() => expect((screen.getByTestId('cmd-frontmatter-description') as HTMLInputElement).value).toBe('typed after'));
    expect((bodyEditor() as HTMLTextAreaElement).value).toBe('token ${TOKEN}');
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
  });

  it('verify3 new-B: an edit refused again during the replacement does not send the rest past the dialog', async () => {
    await openEditor();
    mockedUpdate.mockRejectedValue(new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'secret'));
    fireEvent.change(screen.getByTestId('cmd-frontmatter-description'), { target: { value: 'd sk-1' } });
    fireEvent.change(bodyEditor(), { target: { value: 'body0 sk-2' } });
    await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull(), { timeout: 1500 });
    const route = deferred<{ ok: true }>();
    mockedRoute.mockResolvedValue({ ok: true });
    mockedRoute.mockReturnValueOnce(route.promise as never);
    mockedRead
      .mockResolvedValueOnce(readOf({ frontmatter: { description: 'd ${T1}' }, body: 'body0 ${T2}', mtime: 'm5' }))
      .mockResolvedValue(readOf({ frontmatter: { description: 'd ${T1} more' }, body: 'body0 ${T2}', mtime: 'm6' }));
    await act(async () => { useSecretOnSharedDialogStore.getState().payload?.onMoveToLocal(); });
    // The screen still shows the plain token: this edit carries it too.
    fireEvent.change(screen.getByTestId('cmd-frontmatter-description'), { target: { value: 'd sk-1 more' } });
    await pause(450);
    await act(async () => { route.resolve({ ok: true }); });
    await waitFor(() => expect((bodyEditor() as HTMLTextAreaElement).value).toBe('body0 ${T2}'));
    expect((screen.getByTestId('cmd-frontmatter-description') as HTMLInputElement).value).toBe('d ${T1} more');
    // The held draft was replaced, then the screen with the edit typed meanwhile; none went
    // out as a plain save to be refused again.
    expect(mockedRoute.mock.calls.map((c) => [c[0].payload.edit, c[0].card.expectedMtime])).toEqual([
      [{ frontmatter: { description: 'd sk-1' }, body: 'body0 sk-2' }, 'm0'],
      [{ frontmatter: { description: 'd sk-1 more' }, body: 'body0 sk-2' }, 'm5'],
    ]);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
  });

  it('verify3 new-B: cancelling the dialog keeps the held edits waiting for the next save', async () => {
    await openEditor();
    mockedUpdate.mockRejectedValueOnce(new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'secret'));
    fireEvent.change(screen.getByTestId('cmd-frontmatter-description'), { target: { value: 'd sk-1' } });
    fireEvent.change(bodyEditor(), { target: { value: 'body1' } });
    await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull(), { timeout: 1500 });
    act(() => useSecretOnSharedDialogStore.getState().close());
    await pause(450);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    mockedUpdate.mockResolvedValue(saved('m1'));
    fireEvent.change(screen.getByTestId('cmd-frontmatter-model'), { target: { value: 'opus' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[1][1]).toMatchObject({
      frontmatter: { description: 'd sk-1', model: 'opus' }, body: 'body1',
    });
  });
  it('verify4 new-C: a save queued behind the refused one joins the dialog instead of going out past it', async () => {
    await openEditor();
    let refuse!: (err: unknown) => void;
    mockedUpdate
      .mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }) as never)
      .mockRejectedValue(new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'secret'));
    fireEvent.change(screen.getByTestId('cmd-frontmatter-description'), { target: { value: 'd sk-1' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    // Typed and left past the debounce while the first save is still out.
    fireEvent.change(bodyEditor(), { target: { value: 'body0 sk-2' } });
    await pause(450);
    await act(async () => { refuse(new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'secret')); });
    await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull());
    await pause(50);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    mockedRoute.mockResolvedValue({ ok: true });
    mockedRead.mockResolvedValue(readOf({ frontmatter: { description: 'd ${T1}' }, body: 'body0 ${T2}', mtime: 'm5' }));
    await act(async () => { useSecretOnSharedDialogStore.getState().payload?.onMoveToLocal(); });
    await waitFor(() => expect((bodyEditor() as HTMLTextAreaElement).value).toBe('body0 ${T2}'));
    expect(mockedRoute.mock.calls.map((c) => [c[0].payload.edit, c[0].card.expectedMtime])).toEqual([
      [{ frontmatter: { description: 'd sk-1' }, body: 'body0 sk-2' }, 'm0'],
    ]);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
  });

  it('verify4 new-C: a later edit of the refused field, queued behind it, is what the replacement writes', async () => {
    await openEditor();
    let refuse!: (err: unknown) => void;
    mockedUpdate
      .mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }) as never)
      .mockRejectedValue(new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'secret'));
    fireEvent.change(screen.getByTestId('cmd-frontmatter-description'), { target: { value: 'd sk-1' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    fireEvent.change(screen.getByTestId('cmd-frontmatter-description'), { target: { value: 'd sk-1 more' } });
    await pause(450);
    await act(async () => { refuse(new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'secret')); });
    await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull());
    await pause(50);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    mockedRoute.mockResolvedValue({ ok: true });
    mockedRead.mockResolvedValue(readOf({ frontmatter: { description: 'd ${T1} more' }, mtime: 'm5' }));
    await act(async () => { useSecretOnSharedDialogStore.getState().payload?.onMoveToLocal(); });
    await waitFor(() => expect((screen.getByTestId('cmd-frontmatter-description') as HTMLInputElement).value).toBe('d ${T1} more'));
    // The text added on screen is written, not the older refused copy.
    expect(mockedRoute.mock.calls.map((c) => [c[0].payload.edit, c[0].card.expectedMtime])).toEqual([
      [{ frontmatter: { description: 'd sk-1 more' } }, 'm0'],
    ]);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
  });

  it('verify5 new-D: an edit typed after Overwrite is saved after it, not taken by a save queued before the click', async () => {
    await openEditor();
    const stale = () => new ApiError(409, 'HARNESS_STALE_WRITE', 'stale');
    let refuseSecond!: (err: unknown) => void;
    let n = 0;
    // The file changed elsewhere: every save naming the generation first read is stale.
    mockedUpdate.mockImplementation(async (_card, req) => {
      n += 1;
      if (n === 2) return new Promise((_, reject) => { refuseSecond = reject; }) as never;
      if (req.expectedMtime === 'm0') throw stale();
      return saved(`m${n}`);
    });
    mockedRead.mockResolvedValue(readOf({ mtime: 'mF' }));
    fireEvent.change(bodyEditor(), { target: { value: 'b1' } });
    const overwrite = await screen.findByRole('button', { name: 'Overwrite' }, { timeout: 1500 });
    fireEvent.change(bodyEditor(), { target: { value: 'b2' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2), { timeout: 1500 });
    // Typed and left past the debounce while the second save is still out: a save is queued.
    fireEvent.change(bodyEditor(), { target: { value: 'b3' } });
    await pause(450);
    fireEvent.click(overwrite);
    fireEvent.change(bodyEditor(), { target: { value: 'b3 E' } });
    await act(async () => { refuseSecond(stale()); });
    await pause(600);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Overwrite' })).toBeNull());
    const bodies = mockedUpdate.mock.calls.map((c) => c[1]).filter((r) => r.body !== undefined);
    expect(bodies).not.toContainEqual(expect.objectContaining({ body: 'b3 E', expectedMtime: 'm0' }));
    expect(bodies.at(-1)).toMatchObject({ body: 'b3 E' });
    expect(bodies.at(-1)!.expectedMtime).not.toBe('m0');
  });

  describe('verify6 new-E: a save already out when Reload or Overwrite is clicked', () => {
    const stale = () => new ApiError(409, 'HARNESS_STALE_WRITE', 'stale');
    let refuseSecond: (err: unknown) => void;

    /** The file changed elsewhere (banner up, disk `bodyD` at `mF`); then the description and
     * the body are edited within one debounce and that save waits for its answer. */
    async function staleThenEditBoth() {
      const view = await openEditor();
      let n = 0;
      mockedUpdate.mockImplementation(async () => {
        n += 1;
        if (n === 1) throw stale();
        if (n === 2) return new Promise((_, reject) => { refuseSecond = reject; }) as never;
        return saved(`m${n}`);
      });
      mockedRead.mockResolvedValue(readOf({ body: 'bodyD', raw: '---\ndescription: d\n---\nbodyD', mtime: 'mF' }));
      fireEvent.change(bodyEditor(), { target: { value: 'b1' } });
      await screen.findByRole('button', { name: 'Reload' }, { timeout: 1500 });
      fireEvent.change(screen.getByTestId('cmd-frontmatter-description'), { target: { value: 'dX' } });
      fireEvent.change(bodyEditor(), { target: { value: 'b2' } });
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2), { timeout: 1500 });
      return view;
    }

    it('Reload: the refused save leaves no edit behind to overwrite the disk version kept', async () => {
      const view = await staleThenEditBoth();
      fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
      expect((bodyEditor() as HTMLTextAreaElement).value).toBe('bodyD');
      await act(async () => { refuseSecond(stale()); });
      await pause(600);
      const bannerBack = screen.queryByRole('button', { name: 'Reload' });
      view.unmount();
      await pause(450);
      // Nothing more is written — not even when the editor closes.
      expect(mockedUpdate).toHaveBeenCalledTimes(2);
      // The refusal answered a save Reload superseded: no banner came back for it.
      expect(bannerBack).toBeNull();
    });

    it('Overwrite: the refused save leaves no older edit behind to overwrite the screen written', async () => {
      const view = await staleThenEditBoth();
      fireEvent.change(bodyEditor(), { target: { value: 'b3' } });
      fireEvent.click(screen.getByRole('button', { name: 'Overwrite' }));
      await act(async () => { refuseSecond(stale()); });
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(3));
      await pause(600);
      view.unmount();
      await pause(450);
      expect(mockedUpdate).toHaveBeenCalledTimes(3);
      expect(mockedUpdate.mock.calls[2][1]).toEqual({ frontmatter: { description: 'dX' }, body: 'b3' });
    });
  });
  describe('verify7 new-F: a save already out when Delete is clicked', () => {
    const stale = () => new ApiError(409, 'HARNESS_STALE_WRITE', 'file changed on disk');

    it('the delete goes out under the generation that save wrote, and is not refused', async () => {
      await openEditor();
      const first = deferred<ReturnType<typeof saved>>();
      mockedUpdate.mockReturnValueOnce(first.promise as never);
      // The server refuses a delete made on any generation but the one on disk.
      mockedDelete.mockImplementation(async (req) => {
        if (req.expectedMtime !== 'm1') throw stale();
        return { success: true } as never;
      });
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
      fireEvent.change(bodyEditor(), { target: { value: 'body1' } });
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
      fireEvent.click(screen.getByRole('button', { name: 'Delete command' }));
      await act(async () => { first.resolve(saved('m1')); });
      await waitFor(() => expect(mockedDelete).toHaveBeenCalledTimes(1));
      await pause(50);
      confirmSpy.mockRestore();
      expect(mockedDelete.mock.calls[0][0]).toMatchObject({ expectedMtime: 'm1' });
      expect(screen.queryByText('file changed on disk')).toBeNull();
    });

    it('a save out when Reload is clicked keeps the generation Reload took, so the next save meets the banner', async () => {
      await openEditor();
      let n = 0;
      const forced = deferred<ReturnType<typeof saved>>();
      mockedUpdate.mockImplementation(async () => {
        n += 1;
        if (n === 1) throw stale();
        if (n === 2) return forced.promise as never;
        return saved(`m${n}`);
      });
      mockedRead.mockResolvedValue(readOf({ mtime: 'mF' }));
      fireEvent.change(bodyEditor(), { target: { value: 'b1' } });
      await screen.findByRole('button', { name: 'Reload' }, { timeout: 1500 });
      // Overwrite goes out; Reload is clicked before its answer, putting the disk read on screen.
      fireEvent.click(screen.getByRole('button', { name: 'Overwrite' }));
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
      fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
      await act(async () => { forced.resolve(saved('mO')); });
      fireEvent.change(bodyEditor(), { target: { value: 'b2' } });
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(3), { timeout: 1500 });
      // The screen shows the read at mF, not the forced write: the save is made on mF.
      expect(mockedUpdate.mock.calls[2][1]).toMatchObject({ body: 'b2', expectedMtime: 'mF' });
    });
  });
});
