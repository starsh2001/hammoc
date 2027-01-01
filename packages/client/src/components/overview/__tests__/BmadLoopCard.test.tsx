/**
 * BmadLoopCard Tests — the %bmad-auto runner-loop card (Story 55.2).
 *
 * The spawn path is asserted at the API-module seam (snippet resolve →
 * generated source → hub createInstance → instance-detail navigation);
 * navigation, toasts and the settings probe are mocked at their module seams.
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { RUNNER_RUN_LEVEL_REQUIRED, type BmadStatusResponse, type EngineProvider, type RunnerInstanceRow } from '@hammoc/shared';
import { toast } from 'sonner';
import type { ComponentProps } from 'react';
import { BmadLoopCard as LoopCardView } from '../BmadLoopCard';
import { useProjectSettingsRead } from '../../../hooks/useProjectSettingsRead';
import { effectiveEngineOf } from '../../../hooks/useProjectEffectiveEngine';
import { methodologyLoopMaxOf, useMethodologyLoopMax } from '../../../hooks/useMethodologyLoopMax';
import { loopEngineFor, type LoopEngineState } from '../MethodologyEngineSelect';

/** The card with its cap read from the project settings, as the overview hands it down (Story 66.1). */
function BmadLoopCard(props: Omit<ComponentProps<typeof LoopCardView>, 'cap'>) {
  const cap = useMethodologyLoopMax(props.projectSlug, 'bmadLoopMax');
  return <LoopCardView {...props} cap={cap} />;
}
import { buildBmadAutoLoopScript } from '../../../utils/bmadLoop';
import { ApiError } from '../../../services/api/client';
import i18n from '../../../i18n';

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

// useMethodologyLoopMax subscribes to the settings-changed feed.
vi.mock('../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

const mockCreateInstance = vi.fn();
vi.mock('../../../services/api/scriptRunner', () => ({
  scriptRunnerApi: { createInstance: (...args: unknown[]) => mockCreateInstance(...args) },
}));

const mockResolve = vi.fn();
vi.mock('../../../services/api/snippetsApi', () => ({
  resolveSnippetPrompts: (...args: unknown[]) => mockResolve(...args),
}));

// The project's loop cap (project settings › BMad). Default: no override.
const mockGetSettings = vi.fn();
vi.mock('../../../services/api/projects', () => ({
  projectsApi: { getSettings: (...args: unknown[]) => mockGetSettings(...args) },
}));

function makeData(overrides: {
  prdExists?: boolean;
  archExists?: boolean;
  stories?: Array<{ file: string; status: string }>;
  plannedStories?: number;
}): BmadStatusResponse {
  const { prdExists = true, archExists = true, stories = [], plannedStories } = overrides;
  return {
    config: {},
    documents: {
      prd: { exists: prdExists, path: 'docs/prd.md' },
      architecture: { exists: archExists, path: 'docs/architecture.md' },
      supplementary: [],
    },
    auxiliaryDocuments: [],
    epics: [
      {
        number: 1,
        name: 'Epic 1',
        stories,
        ...(plannedStories !== undefined && { plannedStories }),
      },
    ],
  };
}

const loopData = () => makeData({ stories: [{ file: '1.1.first.story.md', status: 'Draft' }] });

const CLAUDE_READY: LoopEngineState = { engine: 'claude', blocked: null };

function renderCard(data: BmadStatusResponse, loopEngine: LoopEngineState = CLAUDE_READY) {
  return render(
    <MemoryRouter>
      <BmadLoopCard data={data} projectSlug="test-slug" loopEngine={loopEngine} />
    </MemoryRouter>,
  );
}

/** The run button once the project's cap has arrived. */
async function enabledRun(): Promise<HTMLElement> {
  const run = screen.getByTestId('bmad-loop-run');
  await waitFor(() => expect(run).toBeEnabled());
  return run;
}

describe('BmadLoopCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSettings.mockResolvedValue({});
    mockResolve.mockResolvedValue({ prompts: ['%bmad-auto expanded'] });
    mockCreateInstance.mockResolvedValue({
      instance: { instanceId: 'inst-9', displayName: '(ad-hoc) #1', state: 'created' },
    });
  });

  it('expands the snippet, spawns the generated source labeled bmad-auto, and navigates to the instance', async () => {
    renderCard(loopData());

    fireEvent.click(await enabledRun());

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/runner/inst-9'));
    expect(mockResolve).toHaveBeenCalledWith('test-slug', '%bmad-auto');
    expect(mockCreateInstance).toHaveBeenCalledTimes(1);
    const [slug, input] = mockCreateInstance.mock.calls[0];
    expect(slug).toBe('test-slug');
    // Generation-time expansion, embedded verbatim (no project override → default cap 100);
    // the label names the instance "bmad-auto #N" instead of the "ad-hoc #N" fallback.
    expect(input).toEqual({ source: buildBmadAutoLoopScript(100, ['%bmad-auto expanded'], 'claude'), label: 'bmad-auto' });
  });

  it('runs with the project cap from settings (loopMax baseline carried over)', async () => {
    mockGetSettings.mockResolvedValue({ bmadLoopMax: 12, grovespecLoopMax: 50 });
    renderCard(loopData());

    fireEvent.click(await enabledRun());

    await waitFor(() => expect(mockCreateInstance).toHaveBeenCalled());
    expect(mockGetSettings).toHaveBeenCalledWith('test-slug');
    expect(mockCreateInstance.mock.calls[0][1].source).toContain('for (let i = 1; i <= 12; i++)');
  });

  it('RU-04.2.1 v2 #13 — settings it could not read: runs on the default cap and says so', async () => {
    mockGetSettings.mockRejectedValue(new Error('503'));
    renderCard(loopData());

    expect(await screen.findByTestId('bmad-loop-cap-unread')).toHaveTextContent('100');
    fireEvent.click(await enabledRun());

    await waitFor(() => expect(mockCreateInstance).toHaveBeenCalled());
    expect(mockCreateInstance.mock.calls[0][1].source).toContain('for (let i = 1; i <= 100; i++)');
  });

  it('RU-04.2.1 v2 #13 — settings read with no override: the default cap, no warning', async () => {
    renderCard(loopData());

    await enabledRun();
    expect(screen.queryByTestId('bmad-loop-cap-unread')).toBeNull();
  });

  it('keeps the runner off until the project cap has arrived', () => {
    mockGetSettings.mockReturnValue(new Promise(() => {}));
    renderCard(loopData());

    const run = screen.getByTestId('bmad-loop-run');
    expect(run).toBeDisabled();
    fireEvent.click(run);
    expect(mockCreateInstance).not.toHaveBeenCalled();
  });

  it('guards against double-click while a spawn is in flight (no queue gating anymore)', async () => {
    let resolveCreate!: (v: unknown) => void;
    mockCreateInstance.mockReturnValue(new Promise((r) => { resolveCreate = r; }));
    renderCard(loopData());

    const run = await enabledRun();
    fireEvent.click(run);
    await waitFor(() => expect(mockCreateInstance).toHaveBeenCalledTimes(1));
    fireEvent.click(run);
    fireEvent.click(run);
    expect(mockCreateInstance).toHaveBeenCalledTimes(1);
    resolveCreate({ instance: { instanceId: 'inst-9', displayName: 'x', state: 'created' } });
    await waitFor(() => expect(mockNavigate).toHaveBeenCalled());
  });

  it('names the resolved engine on the note and pins it explicitly — Claude included (BS-38)', async () => {
    renderCard(loopData());
    expect(screen.getByTestId('bmad-loop-runner-note')).toHaveTextContent(/Claude/);

    fireEvent.click(await enabledRun());

    await waitFor(() => expect(mockCreateInstance).toHaveBeenCalled());
    expect(mockCreateInstance.mock.calls[0][1].source).toContain("api.session({ engine: 'claude' })");
  });

  it('pins a Codex loop engine into the generated source and says so on the note', async () => {
    renderCard(loopData(), { engine: 'codex', blocked: null });
    expect(screen.getByTestId('bmad-loop-runner-note')).toHaveTextContent(/codex/i);

    fireEvent.click(await enabledRun());

    await waitFor(() => expect(mockCreateInstance).toHaveBeenCalled());
    expect(mockCreateInstance.mock.calls[0][1]).toEqual({
      source: buildBmadAutoLoopScript(100, ['%bmad-auto expanded'], 'codex'),
      label: 'bmad-auto',
    });
    expect(mockCreateInstance.mock.calls[0][1].source).toContain("api.session({ engine: 'codex' })");
  });

  it.each([
    ['resolving', { engine: undefined, blocked: 'resolving' } as LoopEngineState, 'common:nextSteps.loopRunner.engineResolving'],
    ['failed', { engine: undefined, blocked: 'failed', reload: () => {} } as LoopEngineState,'common:nextSteps.loopRunner.engineUnresolved'],
    ['unavailable', { engine: 'codex', blocked: 'unavailable' } as LoopEngineState, 'common:methodologyEngine.codexUnavailable'],
  ])('keeps the runner off with the reason while the loop engine is %s — never another engine', async (_label, loopEngine, reasonKey) => {
    mockGetSettings.mockResolvedValue({ bmadLoopMax: 5 });
    renderCard(loopData(), loopEngine);
    await waitFor(() => expect(mockGetSettings).toHaveBeenCalled());

    const run = screen.getByTestId('bmad-loop-run');
    expect(run).toBeDisabled();
    expect(screen.getByTestId('bmad-loop-engine-blocked')).toHaveTextContent(i18n.t(reasonKey));
    fireEvent.click(run);
    expect(mockCreateInstance).not.toHaveBeenCalled();
  });

  it('toasts the isolation refusal with its reason — never a silent no-op', async () => {
    mockCreateInstance.mockRejectedValue(
      new ApiError(400, 'SCRIPT_RUNNER_ISOLATION_UNAVAILABLE', 'isolated-vm cannot load here'),
    );
    renderCard(loopData());

    fireEvent.click(await enabledRun());

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(mockNavigate).not.toHaveBeenCalled();
    // The isolation code routes to the hub headline + reason description.
    const call = vi.mocked(toast.error).mock.calls[0];
    expect(call[1]).toMatchObject({ description: 'isolated-vm cannot load here' });
  });

  it('toasts a snippet-resolution failure with its reason and never spawns', async () => {
    mockResolve.mockRejectedValue(new ApiError(404, 'SNIPPET_NOT_FOUND', 'Snippet file not found: bmad-auto'));
    renderCard(loopData());

    fireEvent.click(await enabledRun());

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(mockCreateInstance).not.toHaveBeenCalled();
    const call = vi.mocked(toast.error).mock.calls[0];
    expect(call[1]).toMatchObject({ description: 'Snippet file not found: bmad-auto' });
  });

  it('renders the runner disabled under a notice during document phases', () => {
    renderCard(makeData({ prdExists: false }));

    expect(screen.getByTestId('bmad-loop-doc-notice')).toBeInTheDocument();
    const run = screen.getByTestId('bmad-loop-run');
    expect(run).toBeDisabled();
    fireEvent.click(run);
    expect(mockCreateInstance).not.toHaveBeenCalled();
  });

  it('explains the disabled runner without repeating the next-step card story list', () => {
    renderCard(
      makeData({
        stories: [
          { file: '1.1.first.story.md', status: 'Done' },
          { file: '1.2.second.story.md', status: 'Deferred' },
        ],
        plannedStories: 2,
      }),
    );

    expect(screen.queryByText(/Story 1\.2/)).not.toBeInTheDocument();
    expect(screen.getByText('사람 결정 대기')).toBeInTheDocument();
    expect(screen.getByTestId('bmad-loop-run')).toBeDisabled();
  });

  it('renders nothing when everything planned is done', () => {
    const { container } = renderCard(
      makeData({ stories: [{ file: '1.1.first.story.md', status: 'Done' }], plannedStories: 1 }),
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe('BmadLoopCard — a run already going', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSettings.mockResolvedValue({});
    mockResolve.mockResolvedValue({ prompts: ['%bmad-auto expanded'] });
    mockCreateInstance.mockResolvedValue({
      instance: { instanceId: 'inst-9', displayName: 'bmad-auto #4', state: 'created' },
    });
  });

  const run = (over: Partial<RunnerInstanceRow> = {}): RunnerInstanceRow => ({
    instanceId: 'inst-3',
    scriptName: null,
    displayName: 'bmad-auto #3',
    label: 'bmad-auto',
    createdAt: '2026-10-22T00:00:00.000Z',
    state: 'error-paused',
    ...over,
  });
  const renderWith = (runs: RunnerInstanceRow[]) =>
    render(
      <MemoryRouter>
        <BmadLoopCard data={loopData()} projectSlug="test-slug" loopEngine={CLAUDE_READY} launches={{ runs, sessions: [] }} />
      </MemoryRouter>,
    );

  it('names the stopped run under the button, and the button opens it instead of spawning another', async () => {
    renderWith([run()]);
    expect(screen.getByTestId('launched-work-note')).toHaveTextContent('bmad-auto #3');
    expect(screen.getByTestId('launched-work-open')).toHaveAttribute('href', '/project/test-slug/runner/inst-3');
    expect(screen.getByTestId('launched-work-hint')).toHaveTextContent('먼저 이 실행을 끝내세요');

    fireEvent.click(await enabledRun());
    expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/runner/inst-3');
    expect(mockResolve).not.toHaveBeenCalled();
    expect(mockCreateInstance).not.toHaveBeenCalled();
  });

  it('ignores ended runs, other launchers, child runs and saved scripts', async () => {
    renderWith([
      run({ instanceId: 'a', state: 'completed' }),
      run({ instanceId: 'b', label: 'grovespec-next', displayName: 'grovespec-next #1' }),
      run({ instanceId: 'c', parentInstanceId: 'x', rootInstanceId: 'x', depth: 1 }),
      run({ instanceId: 'd', label: undefined, displayName: 'nightly #1', scriptName: 'nightly' }),
    ]);
    expect(screen.queryByTestId('launched-work-note')).not.toBeInTheDocument();
    fireEvent.click(await enabledRun());
    await waitFor(() => expect(mockCreateInstance).toHaveBeenCalledTimes(1));
  });
});

describe('BmadLoopCard — SR-B v2 #25: a start that waited on the run-level pick judges the running loop again', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSettings.mockResolvedValue({});
    mockResolve.mockResolvedValue({ prompts: ['%bmad-auto expanded'] });
  });

  const running: RunnerInstanceRow = {
    instanceId: 'inst-other',
    scriptName: null,
    displayName: 'bmad-auto #1',
    label: 'bmad-auto',
    createdAt: '2026-11-01T00:00:00.000Z',
    state: 'running',
  };
  const card = (runs: RunnerInstanceRow[]) => (
    <MemoryRouter>
      <BmadLoopCard data={loopData()} projectSlug="test-slug" loopEngine={CLAUDE_READY} launches={{ runs, sessions: [], forgetSession: async () => {} }} />
    </MemoryRouter>
  );

  it('a loop started while the pick was open is opened; the picked launch is not sent', async () => {
    mockCreateInstance.mockRejectedValueOnce(new ApiError(409, RUNNER_RUN_LEVEL_REQUIRED, 'pick'));
    const { rerender } = render(card([]));
    fireEvent.click(await enabledRun());
    await screen.findByTestId('runner-run-level-dialog');
    rerender(card([running]));
    fireEvent.click(screen.getByTestId('runner-run-level-bypass'));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/runner/inst-other'));
    expect(mockCreateInstance).toHaveBeenCalledTimes(1); // only the refused first attempt
  });
});

/**
 * RU-04.2.1 v2 #25 — the engine and the cap come from the same settings read.
 * The card runs on the real settings read here (not a prop fixture) — one read
 * for both, as the overview wires it (Story 66.1) — so a read that fails takes
 * both down together, as in the app.
 */
describe('BmadLoopCard — RU-04.2.1 v2 #25: settings it could not read block the loop with a retry', () => {
  function LiveEngineCard({ pick }: { pick?: EngineProvider }) {
    // As the overview wires it: one settings read for the engine and the cap (Story 66.1).
    const projectSettings = useProjectSettingsRead('test-slug', { followGlobalDefault: true });
    const loopEngine = loopEngineFor(
      {
        choice: pick ?? 'default',
        setChoice: () => {},
        engine: pick,
        degraded: false,
        claudeAvailable: true,
        codexAvailable: true,
      },
      effectiveEngineOf(projectSettings),
    );
    return <LoopCardView data={loopData()} projectSlug="test-slug" loopEngine={loopEngine} cap={methodologyLoopMaxOf(projectSettings, 'bmadLoopMax')} />;
  }
  const renderLive = (pick?: EngineProvider) =>
    render(
      <MemoryRouter>
        <LiveEngineCard pick={pick} />
      </MemoryRouter>,
    );

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSettings.mockRejectedValue(new Error('500'));
  });

  it('on Default: off, the reason with a retry, and no "runs on the default cap" line', async () => {
    renderLive();

    expect(await screen.findByTestId('bmad-loop-engine-blocked')).toHaveTextContent(
      i18n.t('common:nextSteps.loopRunner.engineUnresolved'),
    );
    expect(screen.getByTestId('bmad-loop-run')).toBeDisabled();
    expect(screen.getByTestId('bmad-loop-engine-retry')).toBeInTheDocument();
    expect(screen.queryByTestId('bmad-loop-cap-unread')).toBeNull();
  });

  it('a retry that reads reads both again and frees the loop — no page reload', async () => {
    renderLive();
    const retry = await screen.findByTestId('bmad-loop-engine-retry');
    mockGetSettings.mockResolvedValue({ effectiveProvider: 'claude', bmadLoopMax: 7 });
    const before = mockGetSettings.mock.calls.length;

    fireEvent.click(retry);
    // While it reads, the reason is "checking", not the failure.
    expect(screen.getByTestId('bmad-loop-engine-blocked')).toHaveTextContent(
      i18n.t('common:nextSteps.loopRunner.engineResolving'),
    );

    await enabledRun();
    expect(mockGetSettings.mock.calls.length - before).toBe(1); // one read for the engine and the cap (Story 66.1)
    expect(screen.queryByTestId('bmad-loop-engine-blocked')).toBeNull();
    expect(screen.queryByTestId('bmad-loop-cap-unread')).toBeNull();
    expect(screen.getByTestId('bmad-loop-run')).toHaveTextContent('7');
  });

  it('a retry that fails again leaves it as it was', async () => {
    renderLive();
    fireEvent.click(await screen.findByTestId('bmad-loop-engine-retry'));

    expect(await screen.findByTestId('bmad-loop-engine-retry')).toBeInTheDocument();
    expect(screen.getByTestId('bmad-loop-engine-blocked')).toHaveTextContent(
      i18n.t('common:nextSteps.loopRunner.engineUnresolved'),
    );
    expect(screen.getByTestId('bmad-loop-run')).toBeDisabled();
    expect(screen.queryByTestId('bmad-loop-cap-unread')).toBeNull();
  });

  it.each(['claude', 'codex'] as const)('a %s pick on the selector runs on the default cap and says so (#13)', async (pick) => {
    renderLive(pick);

    expect(await screen.findByTestId('bmad-loop-cap-unread')).toHaveTextContent('100');
    await enabledRun();
    expect(screen.queryByTestId('bmad-loop-engine-blocked')).toBeNull();
  });
});
