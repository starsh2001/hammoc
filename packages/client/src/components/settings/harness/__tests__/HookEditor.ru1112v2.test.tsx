/**
 * RU-11.1.2 v2 regression tests — HookEditor: the hook's position after a split (#1),
 * Form↔Raw drafts (#4), no write on open (#6), the pending save on close / mode switch
 * (#8), saves in order with the latest mtime (#9), "Overwrite" resending the refused save
 * (#10), "move to local" for a new hook (#12), the decision builder's quoting (#13) and, from
 * the verify round, "Overwrite" finding its hook again by content (#11), and from verify4 the
 * decision output the engine accepts (#22 — printed unchanged by `/bin/sh` from verify5), the banner after a write (#23), the split notice
 * (#26), the matcher save while the regex is invalid (#27) and the group count (#28, #28 신규-A).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  HarnessHookCard,
  HarnessHookListResponse,
  HarnessHookReadResponse,
  HarnessHookUpdateResponse,
} from '@hammoc/shared';
import { HARNESS_HOOK_EVENTS } from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

// Every t() call, so a test can read the values a label was rendered with.
const { tCalls } = vi.hoisted(() => ({ tCalls: [] as Array<[string, Record<string, unknown> | undefined]> }));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        tCalls.push([key, opts]);
        return opts && typeof opts === 'object' && opts.defaultValue ? String(opts.defaultValue) : key;
      },
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('../../../../services/api/harnessHooksApi', () => ({
  listHooks: vi.fn(),
  copyHook: vi.fn(),
  readHook: vi.fn(),
  createHook: vi.fn(),
  updateHook: vi.fn(),
  deleteHook: vi.fn(),
}));

vi.mock('../../../../services/secretOnSharedRouter', () => ({
  getActionLabelKey: () => 'harness.tools.secretOnShared.action.routeToLocalHook',
  routeToLocal: vi.fn(),
  appendGitignorePattern: vi.fn(),
  describeSiblingNotIgnorable: () => ({ key: 'k', params: {} }),
  REQUIRED_LOCAL_PATTERN: '**/.claude/**/*.local.*',
}));

import { createHook, listHooks, readHook, updateHook } from '../../../../services/api/harnessHooksApi';
import { routeToLocal } from '../../../../services/secretOnSharedRouter';
import { ApiError } from '../../../../services/api/client';
import { useSecretOnSharedDialogStore } from '../../../../stores/secretOnSharedDialogStore';
import { useHarnessHookStore } from '../../../../stores/harnessHookStore';
import { HookEditor } from '../HookEditor';
import { toast } from 'sonner';

const mockedRead = vi.mocked(readHook);
const mockedUpdate = vi.mocked(updateHook);
const mockedCreate = vi.mocked(createHook);
const mockedRoute = vi.mocked(routeToLocal);
const mockedList = vi.mocked(listHooks);

/** A hook list whose PreToolUse column holds `cards`. */
function listOf(cards: HarnessHookCard[]): HarnessHookListResponse {
  const cardsByEvent = Object.fromEntries(HARNESS_HOOK_EVENTS.map((e) => [e, [] as HarnessHookCard[]])) as HarnessHookListResponse['cardsByEvent'];
  cardsByEvent.PreToolUse = cards;
  return { cardsByEvent, malformed: [], promptTypeSupport: 'supported', backupMtimeByScope: {} };
}

function sampleCard(overrides: Partial<HarnessHookCard> = {}): HarnessHookCard {
  return {
    scope: 'project',
    absoluteFile: '/tmp/.claude/settings.json',
    projectSlug: 'slug',
    event: 'PreToolUse',
    groupIndex: 0,
    hookIndex: 0,
    disabledByBackup: false,
    matcher: 'Write',
    config: { type: 'command', command: 'echo A' },
    mtime: 'm1',
    version: 'v1',
    enabled: true,
    ...overrides,
  };
}

function readOf(card: HarnessHookCard, command = 'echo A'): HarnessHookReadResponse {
  return {
    source: card,
    matcher: 'Write',
    config: { type: 'command', command },
    raw: JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command }] }),
    mtime: 'm1',
    version: 'v1',
    disabledByBackup: false,
  };
}

function written(mtime: string, extra: Partial<HarnessHookUpdateResponse> = {}): HarnessHookUpdateResponse {
  return { success: true, mtime, version: `${mtime}-v`, ...extra };
}

const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

async function openEditor(card = sampleCard()) {
  mockedRead.mockResolvedValue(readOf(card));
  const onClose = vi.fn();
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<HookEditor card={card} projectSlug="slug" onClose={onClose} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  const body = await screen.findByDisplayValue('echo A');
  return { onClose, view, body };
}

/** The words a POSIX shell makes of a simple command line — single quotes, `\` and blanks only. */
function shellWords(line: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  for (let i = 0; i < line.length; ) {
    const c = line[i];
    if (c === ' ') {
      if (word !== null) words.push(word);
      word = null;
      i += 1;
    } else if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) throw new Error('unterminated quote');
      word = (word ?? '') + line.slice(i + 1, end);
      i = end + 1;
    } else if (c === '\\') {
      word = (word ?? '') + line[i + 1];
      i += 2;
    } else if (/[\s"$`;|&<>(){}*?[\]#~]/.test(c)) {
      throw new Error(`unquoted special character ${c}`);
    } else {
      word = (word ?? '') + c;
      i += 1;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

const BACKSLASH_ESCAPES: Record<string, string> = {
  '\\': '\\', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
};

/** `\x` sequences as dash's `echo` and `printf` formats read them; an unknown one stays. */
function unescape(text: string): string {
  return text.replace(/\\(.)/gs, (m, c: string) => BACKSLASH_ESCAPES[c] ?? m);
}

/**
 * What `/bin/sh` prints for a decision line on Linux and macOS — the shells the engine runs
 * hooks with. Their `echo` (dash, and macOS's POSIX-mode bash) reads backslash escapes in its
 * arguments; `printf` reads them in its format only and prints a `%s` argument as is.
 */
function shStdout(line: string): string {
  const [cmd, ...args] = shellWords(line);
  if (cmd === 'echo') return `${unescape(args.join(' '))}\n`;
  if (cmd === 'printf') {
    const [format, ...rest] = args;
    if (format.replace(/%s/g, '').includes('%')) throw new Error(`unsupported format ${format}`);
    if ((format.match(/%s/g) ?? []).length !== rest.length) throw new Error('argument count');
    let k = 0;
    return unescape(format).replace(/%s/g, () => rest[k++]);
  }
  throw new Error(`unexpected command ${cmd}`);
}

/** The JSON document a decision line prints under `/bin/sh` — throws when it is not one. */
function printedJson(line: string): unknown {
  return JSON.parse(shStdout(line));
}

describe('HookEditor — RU-11.1.2 v2', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    tCalls.length = 0;
    useHarnessHookStore.getState().reset();
    useSecretOnSharedDialogStore.getState().close();
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
  });

  it('#6: opening the editor writes nothing', async () => {
    await openEditor();
    await pause(450);
    expect(mockedUpdate).not.toHaveBeenCalled();
  });

  it('#1: after "only this hook" moved it into a new group, the next save goes to that group', async () => {
    const card = sampleCard();
    const empty = Object.fromEntries(HARNESS_HOOK_EVENTS.map((e) => [e, []])) as never as Record<string, HarnessHookCard[]>;
    useHarnessHookStore.setState({
      cardsByEvent: { ...empty, PreToolUse: [card, sampleCard({ hookIndex: 1, config: { type: 'command', command: 'echo B' } })] } as never,
    });
    const { body } = await openEditor(card);
    const user = userEvent.setup();
    await user.click(screen.getByLabelText('Only this hook (extract into its own group)'));
    mockedUpdate.mockResolvedValueOnce(written('m2', { newGroupIndex: 1, newHookIndex: 0 }));
    await user.click(screen.getByRole('button', { name: 'Save matcher' }));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));

    mockedUpdate.mockResolvedValueOnce(written('m3'));
    await user.type(body, 'X');
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[1][0]).toMatchObject({ groupIndex: 1, hookIndex: 0 });
    expect(mockedUpdate.mock.calls[1][1]).toMatchObject({ config: { command: 'echo AX' }, expectedMtime: 'm2' });
  });

  it('#4: after a raw save, going back to Form shows the raw values and writes nothing', async () => {
    await openEditor();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Raw' }));
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo B' }] }) },
    });
    mockedUpdate.mockResolvedValueOnce(written('m2'));
    await user.click(screen.getByRole('button', { name: 'Save raw JSON' }));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: 'Form' }));
    await pause(450);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    expect(screen.getByDisplayValue('echo B')).toBeInTheDocument();
  });

  it('#4: a form edit shows in Raw, other fields of the hook kept', async () => {
    const card = sampleCard();
    mockedRead.mockResolvedValue({
      ...readOf(card),
      raw: JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo A', async: true }] }),
    });
    await act(async () => {
      render(<HookEditor card={card} projectSlug="slug" onClose={() => {}} />);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    });
    const user = userEvent.setup();
    mockedUpdate.mockResolvedValue(written('m2'));
    await user.type(await screen.findByDisplayValue('echo A'), 'X');
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    await user.click(screen.getByRole('button', { name: 'Raw' }));
    const raw = JSON.parse((screen.getByRole('textbox') as HTMLTextAreaElement).value);
    expect(raw.hooks[0]).toEqual({ type: 'command', command: 'echo AX', async: true });
  });

  it('#8: closing right after typing still saves the edit', async () => {
    const { body, view } = await openEditor();
    mockedUpdate.mockResolvedValue(written('m2'));
    fireEvent.change(body, { target: { value: 'echo AX' } });
    view.unmount();
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
    expect(mockedUpdate.mock.calls[0][1]).toMatchObject({ config: { command: 'echo AX' } });
  });

  it('#8: switching to Raw right after typing still saves the edit', async () => {
    const { body } = await openEditor();
    mockedUpdate.mockResolvedValue(written('m2'));
    fireEvent.change(body, { target: { value: 'echo AY' } });
    fireEvent.click(screen.getByRole('button', { name: 'Raw' }));
    await pause(450);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    expect(mockedUpdate.mock.calls[0][1]).toMatchObject({ config: { command: 'echo AY' } });
  });

  it('#9: an edit typed during a save goes out after it, with the mtime it wrote', async () => {
    const { body } = await openEditor();
    let finishFirst!: (r: HarnessHookUpdateResponse) => void;
    mockedUpdate.mockImplementationOnce(() => new Promise((r) => { finishFirst = r; }));
    mockedUpdate.mockResolvedValueOnce(written('m3'));
    fireEvent.change(body, { target: { value: 'echo AX' } });
    await pause(400);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    fireEvent.change(body, { target: { value: 'echo AXY' } });
    await pause(400);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    await act(async () => finishFirst(written('m2')));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    expect(mockedUpdate.mock.calls[1][1]).toMatchObject({ config: { command: 'echo AXY' }, expectedMtime: 'm2' });
  });

  it('#10: "Overwrite" after a refused matcher save sends the matcher', async () => {
    await openEditor();
    const user = userEvent.setup();
    const matcherInput = screen.getByDisplayValue('Write');
    fireEvent.change(matcherInput, { target: { value: 'Read' } });
    mockedUpdate.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale'));
    await user.click(screen.getByRole('button', { name: 'Save matcher' }));
    await screen.findByText('harness.hook.editor.staleBanner');
    mockedList.mockResolvedValueOnce(listOf([sampleCard({ mtime: 'm5', version: 'v5' })]));
    mockedUpdate.mockResolvedValueOnce(written('m9'));
    await user.click(screen.getByRole('button', { name: 'harness.hook.editor.staleOverwrite' }));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    const body = mockedUpdate.mock.calls[1][1];
    expect(body).toMatchObject({ matcher: 'Read', expectedMtime: 'm5' });
    expect(body).not.toHaveProperty('config');
  });

  it('#10: "Overwrite" after a refused raw save sends the raw text', async () => {
    await openEditor();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Raw' }));
    const rawText = JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo R' }] });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: rawText } });
    mockedUpdate.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale'));
    await user.click(screen.getByRole('button', { name: 'Save raw JSON' }));
    await screen.findByText('harness.hook.editor.staleBanner');
    mockedList.mockResolvedValueOnce(listOf([sampleCard({ mtime: 'm5', version: 'v5' })]));
    mockedUpdate.mockResolvedValueOnce(written('m9'));
    await user.click(screen.getByRole('button', { name: 'harness.hook.editor.staleOverwrite' }));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    expect(mockedUpdate.mock.calls[1][1]).toEqual({ raw: rawText, expectedMtime: 'm5', expectedVersion: 'v5' });
  });

  it('#12: "move to local" for a refused new hook saves it to the local file and closes', async () => {
    const onClose = vi.fn();
    await act(async () => {
      render(<HookEditor createForEvent="PreToolUse" projectSlug="slug" onClose={onClose} />);
    });
    const user = userEvent.setup();
    fireEvent.change(screen.getAllByRole('textbox').at(-1)!, { target: { value: 'echo "Bearer secret"' } });
    mockedCreate.mockRejectedValueOnce(new ApiError(409, 'HARNESS_SECRET_ON_SHARED', 'blocked', { relativePath: '.claude/settings.json' }));
    mockedRoute.mockResolvedValueOnce({ ok: true });
    await user.click(screen.getByRole('button', { name: 'Create hook' }));
    await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull());
    await act(async () => {
      useSecretOnSharedDialogStore.getState().payload!.onMoveToLocal();
    });
    await waitFor(() => expect(mockedRoute).toHaveBeenCalledTimes(1));
    const input = mockedRoute.mock.calls[0][0];
    expect(input.card.hookEvent).toBe('PreToolUse');
    expect(JSON.parse(input.payload.hookRaw!)).toEqual({ hooks: [{ type: 'command', command: 'echo "Bearer secret"' }] });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("#13: the decision builder quotes a reason with ' so the shell prints the JSON", async () => {
    const { body } = await openEditor();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /PreToolUse decision builder/ }));
    await user.click(screen.getByLabelText('harness.hook.editor.decisionForm.decisionDeny'));
    fireEvent.change(screen.getByPlaceholderText('harness.hook.editor.decisionForm.reasonPlaceholder'), {
      target: { value: "don't run this" },
    });
    await user.click(screen.getByLabelText('harness.hook.editor.decisionForm.insertModeReplace'));
    await user.click(screen.getByRole('button', { name: 'Generate shell snippet from form' }));
    const command = (body as HTMLTextAreaElement).value;
    // The engine's PreToolUse output shape (verify4 #22): `hookEventName` required, the reason
    // in `permissionDecisionReason`.
    expect(printedJson(command)).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: "don't run this" },
    });
  });

  describe('verify4', () => {
    // The SDK's `PreToolUseHookSpecificOutput`: `hookEventName: 'PreToolUse'` is required —
    // without it the engine drops the decision and the tool runs.
    const decisionOf = (line: string) =>
      (printedJson(line) as { hookSpecificOutput: Record<string, unknown> }).hookSpecificOutput;

    it('#22: every quick template prints a decision the engine accepts', async () => {
      const card = sampleCard({ config: { type: 'command', command: '' } });
      mockedRead.mockResolvedValue({ ...readOf(card, ''), config: { type: 'command', command: '' } });
      await act(async () => {
        render(<HookEditor card={card} projectSlug="slug" onClose={vi.fn()} />);
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
      });
      const body = screen.getAllByRole('textbox').at(-1) as HTMLTextAreaElement;
      for (const d of ['allow', 'deny', 'ask'] as const) {
        fireEvent.change(body, { target: { value: '' } });
        fireEvent.click(screen.getByRole('button', { name: `harness.hook.editor.decisionTemplate.${d}` }));
        const out = decisionOf(body.value);
        expect(out).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: d });
        expect(out).not.toHaveProperty('systemMessage');
      }
    });

    it('#22: a decision put in front of an existing body is the hook\'s only stdout — the body\'s output goes to stderr', async () => {
      const { body } = await openEditor();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: /PreToolUse decision builder/ }));
      await user.click(screen.getByLabelText('harness.hook.editor.decisionForm.decisionDeny'));
      // Prepend is the default insert mode.
      await user.click(screen.getByRole('button', { name: 'Generate shell snippet from form' }));
      const [decision, ...rest] = (body as HTMLTextAreaElement).value.split('\n');
      expect(decisionOf(decision)).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
      // The old body still runs, inside a group whose stdout is sent to stderr.
      expect(rest.join('\n')).toBe('{\necho A\n} >&2');

      // The same for a quick template.
      fireEvent.change(body, { target: { value: 'echo A' } });
      fireEvent.click(screen.getByRole('button', { name: 'harness.hook.editor.decisionTemplate.ask' }));
      expect((body as HTMLTextAreaElement).value.split('\n').slice(1).join('\n')).toBe('{\necho A\n} >&2');
    });

    // verify5: the engine runs hooks with `/bin/sh` — dash in the Docker image, POSIX-mode bash
    // on macOS — whose `echo` turns the JSON's `\n`, `\\`, `\t` into the characters they name.
    it('#22 (verify5): a two-line deny reason still prints one valid JSON document under /bin/sh', async () => {
      const { body } = await openEditor();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: /PreToolUse decision builder/ }));
      await user.click(screen.getByLabelText('harness.hook.editor.decisionForm.decisionDeny'));
      const reason = 'rm -rf is blocked\nuse the trash instead';
      fireEvent.change(screen.getByPlaceholderText('harness.hook.editor.decisionForm.reasonPlaceholder'), {
        target: { value: reason },
      });
      await user.click(screen.getByLabelText('harness.hook.editor.decisionForm.insertModeReplace'));
      await user.click(screen.getByRole('button', { name: 'Generate shell snippet from form' }));
      expect(decisionOf((body as HTMLTextAreaElement).value)).toEqual({
        hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason,
      });
    });

    it('#22 (verify5): an allow input with backslashes and a line break reaches the engine unchanged', async () => {
      const { body } = await openEditor();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: /PreToolUse decision builder/ }));
      await user.click(screen.getByLabelText('harness.hook.editor.decisionForm.decisionAllow'));
      const updatedInput = { command: "grep 'a\\.b' C:\\tmp\\new && git commit -m 'one\ntwo'" };
      fireEvent.change(screen.getByPlaceholderText('harness.hook.editor.decisionForm.updatedInputPlaceholder'), {
        target: { value: JSON.stringify(updatedInput) },
      });
      await user.click(screen.getByLabelText('harness.hook.editor.decisionForm.insertModeReplace'));
      await user.click(screen.getByRole('button', { name: 'Generate shell snippet from form' }));
      expect(decisionOf((body as HTMLTextAreaElement).value)).toEqual({
        hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput,
      });
    });

    it('#23: creating a hook shows the "applies from the next message" banner; a failed create does not', async () => {
      mockedCreate.mockRejectedValueOnce(new ApiError(500, 'HARNESS_WRITE_ERROR', 'disk full'));
      const { unmount } = render(<HookEditor createForEvent="PreToolUse" projectSlug="slug" onClose={vi.fn()} />);
      const user = userEvent.setup();
      fireEvent.change(screen.getAllByRole('textbox').at(-1)!, { target: { value: 'echo new' } });
      await user.click(screen.getByRole('button', { name: 'Create hook' }));
      await screen.findByText('disk full');
      expect(useHarnessHookStore.getState().bannerVisible).toBe(false);
      unmount();

      mockedCreate.mockResolvedValueOnce({ success: true, mtime: 'm2', version: 'v2', newGroupIndex: 1, newHookIndex: 0 } as never);
      mockedList.mockResolvedValue(listOf([]));
      const onClose = vi.fn();
      render(<HookEditor createForEvent="PreToolUse" projectSlug="slug" onClose={onClose} />);
      fireEvent.change(screen.getAllByRole('textbox').at(-1)!, { target: { value: 'echo new' } });
      await user.click(screen.getByRole('button', { name: 'Create hook' }));
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(useHarnessHookStore.getState().bannerVisible).toBe(true);
    });

    it('#23: an edit saved to an existing hook shows the banner too', async () => {
      const { body } = await openEditor();
      mockedUpdate.mockResolvedValueOnce(written('m2'));
      fireEvent.change(body, { target: { value: 'echo AX' } });
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
      await waitFor(() => expect(useHarnessHookStore.getState().bannerVisible).toBe(true));
    });

    it('#26: "only this hook" says the hook moved to a new group', async () => {
      const card = sampleCard();
      useHarnessHookStore.setState({
        cardsByEvent: { ...listOf([card, sampleCard({ hookIndex: 1, config: { type: 'command', command: 'echo B' } })]).cardsByEvent },
      });
      await openEditor(card);
      const user = userEvent.setup();
      await user.click(screen.getByLabelText('Only this hook (extract into its own group)'));
      mockedUpdate.mockResolvedValueOnce(written('m2', { newGroupIndex: 1, newHookIndex: 0 }));
      await user.click(screen.getByRole('button', { name: 'Save matcher' }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('harness.hook.editor.matcher.applyOption.afterSplitToast'));
    });

    it('#27: "Save matcher" is off while the matcher is not a valid regex', async () => {
      await openEditor();
      const save = screen.getByRole('button', { name: 'Save matcher' });
      fireEvent.change(screen.getByDisplayValue('Write'), { target: { value: '(unclosed' } });
      await waitFor(() => expect(save).toBeDisabled());
      fireEvent.change(screen.getByDisplayValue('(unclosed'), { target: { value: 'Read' } });
      await waitFor(() => expect(save).toBeEnabled());
    });

    it('#28: the apply-to-group option counts every hook of the group, this one included', async () => {
      const card = sampleCard();
      useHarnessHookStore.setState({
        cardsByEvent: listOf([
          card,
          sampleCard({ hookIndex: 1, config: { type: 'command', command: 'echo B' } }),
          sampleCard({ hookIndex: 2, config: { type: 'command', command: 'echo C' } }),
        ]).cardsByEvent,
      });
      await openEditor(card);
      expect(screen.getByLabelText('harness.hook.editor.matcher.applyOption.sharedWithSiblings')).toBeInTheDocument();
      expect(tCalls.some(([key, opts]) => key === 'harness.hook.editor.matcher.applyOption.sharedWithSiblings' && opts?.count === 3)).toBe(true);
    });

    it('#28 신규-A: a turned-off hook in the backup file\'s group of the same number is no sibling', async () => {
      const card = sampleCard();
      useHarnessHookStore.setState({
        cardsByEvent: listOf([
          card,
          // Group 0 of hooks.disabled.json — another file's group.
          sampleCard({ disabledByBackup: true, enabled: false, matcher: 'Bash', config: { type: 'command', command: 'echo off' } }),
        ]).cardsByEvent,
      });
      await openEditor(card);
      // A one-hook group: no "apply to the whole group / only this hook" choice to make.
      expect(screen.queryByLabelText('Only this hook (extract into its own group)')).toBeNull();
    });
  });

  describe('#11: "Overwrite" finds the edited hook again instead of trusting its position', () => {
    // Group [A, B, C] with B open; an outside edit has changed the file since.
    const hook = (hookIndex: number, command: string, extra: Partial<HarnessHookCard> = {}) =>
      sampleCard({ hookIndex, config: { type: 'command', command }, mtime: 'm5', version: 'v5', ...extra });

    async function openOnBAndRefuse() {
      const card = sampleCard({ hookIndex: 1, config: { type: 'command', command: 'echo B' } });
      mockedRead.mockResolvedValue(readOf(card, 'echo B'));
      await act(async () => {
        render(<HookEditor card={card} projectSlug="slug" onClose={vi.fn()} />);
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
      });
      const body = await screen.findByDisplayValue('echo B');
      mockedUpdate.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale'));
      fireEvent.change(body, { target: { value: 'echo B2' } });
      await screen.findByText('harness.hook.editor.staleBanner');
      return body;
    }

    it('A deleted outside: the edit goes to B where it now sits, under the file\'s current generation — C is untouched', async () => {
      await openOnBAndRefuse();
      mockedList.mockResolvedValueOnce(listOf([hook(0, 'echo B'), hook(1, 'echo C')]));
      mockedUpdate.mockResolvedValueOnce(written('m9'));
      await userEvent.setup().click(screen.getByRole('button', { name: 'harness.hook.editor.staleOverwrite' }));
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
      const [loc, body] = mockedUpdate.mock.calls[1];
      expect(loc).toMatchObject({ groupIndex: 0, hookIndex: 0 });
      expect(body).toEqual({ config: { type: 'command', command: 'echo B2' }, expectedMtime: 'm5', expectedVersion: 'v5' });
    });

    it('B gone: nothing is written; "Add as a new hook" appends the edit to the same file and the editor follows it', async () => {
      const body = await openOnBAndRefuse();
      mockedList.mockResolvedValue(listOf([hook(0, 'echo C')]));
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'harness.hook.editor.staleOverwrite' }));
      await screen.findByText('harness.hook.editor.staleTargetMissing');
      expect(mockedUpdate).toHaveBeenCalledTimes(1);

      mockedCreate.mockResolvedValueOnce({ success: true, newGroupIndex: 1, newHookIndex: 0, mtime: 'm6', version: 'v6' });
      await user.click(screen.getByRole('button', { name: 'harness.hook.editor.staleAddAsNew' }));
      await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
      const req = mockedCreate.mock.calls[0][0];
      expect(req).toMatchObject({ scope: 'project', projectSlug: 'slug', event: 'PreToolUse' });
      expect(req).not.toHaveProperty('disabledByBackup');
      expect(JSON.parse(req.raw!)).toEqual({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo B2' }] });
      await waitFor(() => expect(screen.queryByText('harness.hook.editor.staleTargetMissing')).toBeNull());
      expect(mockedUpdate).toHaveBeenCalledTimes(1);

      mockedUpdate.mockResolvedValueOnce(written('m7'));
      fireEvent.change(body, { target: { value: 'echo B3' } });
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
      expect(mockedUpdate.mock.calls[1][0]).toMatchObject({ groupIndex: 1, hookIndex: 0 });
      expect(mockedUpdate.mock.calls[1][1]).toMatchObject({ config: { command: 'echo B3' }, expectedMtime: 'm6' });
    });

    it('two hooks now match B: nothing is written; Cancel returns to the conflict banner', async () => {
      await openOnBAndRefuse();
      mockedList.mockResolvedValueOnce(listOf([hook(0, 'echo B'), hook(1, 'echo B')]));
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'harness.hook.editor.staleOverwrite' }));
      await screen.findByText('harness.hook.editor.staleTargetMissing');
      expect(mockedUpdate).toHaveBeenCalledTimes(1);
      await user.click(screen.getByRole('button', { name: 'button.cancel' }));
      expect(screen.getByText('harness.hook.editor.staleBanner')).toBeTruthy();
      expect(mockedCreate).not.toHaveBeenCalled();
    });

    describe("the hook's old position is gone (verify2)", () => {
      // Group [A, B] with B (1) open; an outside edit deleted A, so there is no hook 1 now.
      async function openOnBWithPositionGone(
        readError = new ApiError(404, 'HARNESS_HOOK_NOT_FOUND', 'hook not found'),
        readAtNewPosition?: HarnessHookReadResponse,
      ) {
        const card = sampleCard({ hookIndex: 1, config: { type: 'command', command: 'echo B' } });
        mockedRead.mockResolvedValueOnce(readOf(card, 'echo B'));
        await act(async () => {
          render(<HookEditor card={card} projectSlug="slug" onClose={vi.fn()} />);
          for (let i = 0; i < 5; i += 1) await Promise.resolve();
        });
        const body = await screen.findByDisplayValue('echo B');
        mockedUpdate.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale'));
        mockedRead.mockRejectedValueOnce(readError);
        if (readAtNewPosition) mockedRead.mockResolvedValueOnce(readAtNewPosition);
        fireEvent.change(body, { target: { value: 'echo B2' } });
        return body;
      }

      it('B now sits at 0: the conflict banner shows it, and "Reload" moves the editor there', async () => {
        mockedList.mockResolvedValueOnce(listOf([hook(0, 'echo B')]));
        const body = await openOnBWithPositionGone(undefined, { ...readOf(hook(0, 'echo B'), 'echo B'), mtime: 'm5', version: 'v5' });
        await screen.findByText('harness.hook.editor.staleBanner');
        expect(mockedRead.mock.calls.at(-1)![0]).toMatchObject({ groupIndex: 0, hookIndex: 0 });

        await userEvent.setup().click(screen.getByRole('button', { name: 'harness.hook.editor.staleReload' }));
        mockedUpdate.mockResolvedValueOnce(written('m9'));
        fireEvent.change(body, { target: { value: 'echo B3' } });
        await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
        expect(mockedUpdate.mock.calls[1][0]).toMatchObject({ groupIndex: 0, hookIndex: 0 });
        expect(mockedUpdate.mock.calls[1][1]).toMatchObject({ config: { command: 'echo B3' }, expectedMtime: 'm5' });
      });

      it('B gone as well: the banner says the hook was not found and offers "Add as a new hook"', async () => {
        mockedList.mockResolvedValue(listOf([hook(0, 'echo C')]));
        await openOnBWithPositionGone();
        await screen.findByText('harness.hook.editor.staleTargetMissing');
        expect(screen.getByRole('button', { name: 'harness.hook.editor.staleAddAsNew' })).toBeTruthy();
        expect(mockedUpdate).toHaveBeenCalledTimes(1);

        // Cancel: there is no disk version to reload, so the banner goes; nothing is written.
        await userEvent.setup().click(screen.getByRole('button', { name: 'button.cancel' }));
        expect(screen.queryByText('harness.hook.editor.staleBanner')).toBeNull();
        expect(screen.queryByText('harness.hook.editor.staleTargetMissing')).toBeNull();
        expect(mockedCreate).not.toHaveBeenCalled();
      });

      it('another read failure is shown, not swallowed', async () => {
        await openOnBWithPositionGone(new ApiError(500, 'INTERNAL', 'disk read failed'));
        expect(await screen.findByText('disk read failed')).toBeTruthy();
        expect(mockedList).not.toHaveBeenCalled();
      });
    });
  });
});
