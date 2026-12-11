/**
 * StoryRunLauncher Tests (Story 55.2, AC4) — code generation shape, parameter
 * mapping, eligibility filtering, the collapsed fold (absent without stories), and the editor-load path
 * (onGenerate) — never a direct run.
 */

import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RunnerScriptEntry } from '@hammoc/shared';
import { StoryRunLauncher, buildStoryRunSource } from '../StoryRunLauncher';
import { ApiError } from '../../../services/api/client';

const mockGetStories = vi.fn();
vi.mock('../../../services/api/bmadStatus', () => ({
  bmadStatusApi: { getStoryCatalog: (...args: unknown[]) => mockGetStories(...args) },
}));

const SCRIPTS: RunnerScriptEntry[] = [
  {
    name: 'impl-story',
    size: 100,
    mtime: 'm1',
    params: {
      story: { type: 'string', required: true },
      mode: { type: 'string' },
      retries: { type: 'number' },
    },
  },
  // No string parameter — cannot receive a story number.
  { name: 'no-strings', size: 50, mtime: 'm2', params: { count: { type: 'number' } } },
  // Malformed declaration — excluded with the reason counted (54.2 ⑶).
  { name: 'broken', size: 10, mtime: 'm3', paramsError: 'bad header' },
];

const STORIES = [
  { storyNum: '1.1', epicNum: 1, storyIndex: 1, title: 'first' },
  { storyNum: '1.2', epicNum: 1, storyIndex: 2, title: 'second' },
  { storyNum: '2.1', epicNum: 2, storyIndex: 1 },
];

function renderLauncher(scripts: RunnerScriptEntry[] | null = SCRIPTS) {
  const onGenerate = vi.fn();
  render(<StoryRunLauncher projectSlug="test-slug" scripts={scripts} onGenerate={onGenerate} />);
  return onGenerate;
}

/** The launcher is a fold, collapsed by default — open it by its title. */
async function openLauncher() {
  const launcher = await screen.findByTestId('runner-story-launcher');
  expect(launcher).not.toHaveAttribute('open');
  fireEvent.click(screen.getByText('스토리 일괄 실행 코드 만들기'));
  expect(launcher).toHaveAttribute('open');
  return launcher;
}

describe('buildStoryRunSource', () => {
  it('emits one sequential api.run line per story, param mapped', () => {
    const src = buildStoryRunSource('impl-story', 'story', ['1.1', '1.2']);
    const lines = src.split('\n');
    expect(lines[0]).toContain('review, dry-run, then run');
    expect(lines[1]).toBe('api.log(`story 1/2: 1.1`);');
    expect(lines[2]).toBe('await api.run(`impl-story`, { "story": `1.1` });');
    expect(lines[3]).toBe('api.log(`story 2/2: 1.2`);');
    expect(lines[4]).toBe('await api.run(`impl-story`, { "story": `1.2` });');
  });

  it('embeds names and numbers through the safe stringifier', () => {
    const src = buildStoryRunSource('we`ird', 'p', ['BS-1']);
    expect(src).toContain('we\\`ird');
    expect(() => new Function(`return (async (api) => {\n${src}\n})`)).not.toThrow();
  });
});

describe('StoryRunLauncher', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetStories.mockResolvedValue({ stories: STORIES });
  });

  it('generates the driver code into the editor (never runs anything)', async () => {
    const onGenerate = renderLauncher();

    await openLauncher();
    fireEvent.change(screen.getByTestId('story-launcher-script'), { target: { value: 'impl-story' } });
    // Pick out of file order — generation keeps the story-file order.
    fireEvent.click(screen.getByRole('checkbox', { name: /2\.1/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /1\.1/ }));
    fireEvent.click(screen.getByTestId('story-launcher-generate'));

    expect(onGenerate).toHaveBeenCalledTimes(1);
    expect(onGenerate).toHaveBeenCalledWith(buildStoryRunSource('impl-story', 'story', ['1.1', '2.1']));
  });

  it('maps the chosen string parameter into the generated calls', async () => {
    const onGenerate = renderLauncher();

    await openLauncher();
    fireEvent.change(screen.getByTestId('story-launcher-script'), { target: { value: 'impl-story' } });
    fireEvent.change(screen.getByTestId('story-launcher-param'), { target: { value: 'mode' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /1\.2/ }));
    fireEvent.click(screen.getByTestId('story-launcher-generate'));

    expect(onGenerate.mock.calls[0][0]).toContain('{ "mode": `1.2` }');
  });

  it('offers only string parameters and only declaration-clean scripts, counting exclusions', async () => {
    renderLauncher();

    await openLauncher();
    const scriptOptions = [...screen.getByTestId('story-launcher-script').querySelectorAll('option')]
      .map((o) => o.getAttribute('value'))
      .filter((v) => v !== '');
    expect(scriptOptions).toEqual(['impl-story']); // no-strings + broken excluded
    expect(screen.getByTestId('story-launcher-excluded').textContent).toContain('2');

    fireEvent.change(screen.getByTestId('story-launcher-script'), { target: { value: 'impl-story' } });
    const paramOptions = [...screen.getByTestId('story-launcher-param').querySelectorAll('option')]
      .map((o) => o.getAttribute('value'));
    expect(paramOptions).toEqual(['story', 'mode']); // the number param never appears
  });

  it('disables generate until a script and at least one story are picked', async () => {
    const onGenerate = renderLauncher();

    await openLauncher();
    const generate = screen.getByTestId('story-launcher-generate');
    expect(generate).toBeDisabled();
    fireEvent.change(screen.getByTestId('story-launcher-script'), { target: { value: 'impl-story' } });
    expect(generate).toBeDisabled(); // still no story picked
    fireEvent.click(screen.getByRole('checkbox', { name: /1\.1/ }));
    expect(generate).toBeEnabled();
    expect(onGenerate).not.toHaveBeenCalled();
  });

  it('empty state: no eligible saved scripts', async () => {
    renderLauncher([SCRIPTS[1], SCRIPTS[2]]);
    await openLauncher();
    expect(screen.getByTestId('story-launcher-no-scripts')).toBeInTheDocument();
    expect(screen.queryByTestId('story-launcher-generate')).not.toBeInTheDocument();
  });

  it('starts collapsed with the title as its summary and the generate label inside', async () => {
    renderLauncher();
    const launcher = await screen.findByTestId('runner-story-launcher');
    expect(launcher.tagName).toBe('DETAILS');
    expect(launcher.querySelector('summary')).toHaveTextContent('스토리 일괄 실행 코드 만들기');
    expect(launcher).not.toHaveAttribute('open');
    await openLauncher();
    expect(screen.getByTestId('story-launcher-generate')).toHaveTextContent('에디터에 코드 만들기');
  });

  it('no stories in the project: the launcher renders nothing at all', async () => {
    mockGetStories.mockResolvedValue({ stories: [] });
    const { container } = render(<StoryRunLauncher projectSlug="test-slug" scripts={SCRIPTS} onGenerate={vi.fn()} />);
    await waitFor(() => expect(mockGetStories).toHaveBeenCalledWith('test-slug'));
    // Let the resolved fetch settle, then confirm nothing was drawn.
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByTestId('runner-story-launcher')).not.toBeInTheDocument();
  });

  it('a read catalog without a PRD (200 + error) renders nothing, like an empty one', async () => {
    mockGetStories.mockResolvedValue({ stories: [], error: 'no PRD content' });
    const { container } = render(<StoryRunLauncher projectSlug="test-slug" scripts={SCRIPTS} onGenerate={vi.fn()} />);
    await waitFor(() => expect(mockGetStories).toHaveBeenCalledWith('test-slug'));
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });
});

describe('StoryRunLauncher — RU-15.2 verify12 new-A (unreadable catalog)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('a server error shows its sentence with a retry instead of hiding like "no stories"', async () => {
    mockGetStories.mockRejectedValueOnce(
      new ApiError(500, 'CONFIG_UNREADABLE', 'BMad config could not be read: bad indent'),
    );
    renderLauncher();

    const error = await screen.findByTestId('runner-story-launcher-error');
    expect(error).toHaveTextContent('스토리 일괄 실행 코드 만들기');
    expect(screen.getByRole('alert')).toHaveTextContent('BMad config could not be read: bad indent');
    expect(screen.queryByTestId('runner-story-launcher')).not.toBeInTheDocument();

    // Retry sends the same request again; on success the launcher appears.
    mockGetStories.mockResolvedValueOnce({ stories: STORIES });
    fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    expect(await screen.findByTestId('runner-story-launcher')).toBeInTheDocument();
    expect(mockGetStories).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('runner-story-launcher-error')).not.toBeInTheDocument();
  });

  it('a network failure (no server sentence) shows the generic load error', async () => {
    mockGetStories.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    renderLauncher();

    expect(await screen.findByRole('alert')).toHaveTextContent('스크립트 러너 정보를 불러오지 못했습니다.');
    expect(screen.getByRole('button', { name: '다시 시도' })).toBeInTheDocument();
  });
});

describe('StoryRunLauncher — RU-15.2 v2 #13 (list width)', () => {
  // jsdom does no layout, so this pins the classes that bind the list to the card;
  // the measured width is checked by integration scenario Z-09-07.
  it('the story list fieldset drops its min-content minimum and titles wrap instead of clipping', async () => {
    const longTitle = `Z${'a'.repeat(78)}Z`;
    mockGetStories.mockResolvedValue({ stories: [{ storyNum: '1.1', epicNum: 1, storyIndex: 1, title: longTitle }] });
    renderLauncher();
    await openLauncher();

    const fieldset = screen.getByTestId('story-launcher-stories').closest('fieldset');
    expect(fieldset).toHaveClass('min-w-0');
    const title = screen.getByText(longTitle);
    expect(title).toHaveClass('min-w-0', 'break-words');
    expect(title).not.toHaveClass('truncate');
  });
});

describe('buildStoryRunSource — RU-15.2 v2 #5', () => {
  async function runArgs(paramName: string) {
    const src = buildStoryRunSource('impl-story', paramName, ['55.1']);
    const calls: Array<[string, Record<string, unknown>]> = [];
    const api = { log: () => {}, run: async (name: string, args: Record<string, unknown>) => void calls.push([name, args]) };
    await new Function(`return (async (api) => {\n${src}\n})`)()(api);
    return calls[0][1];
  }

  it('a `__proto__` parameter reaches the child as an own argument, not a prototype assignment', async () => {
    const args = await runArgs('__proto__');
    expect(Object.prototype.hasOwnProperty.call(args, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(args, '__proto__')?.value).toBe('55.1');
    expect(Object.getPrototypeOf(args)).toBe(Object.prototype);
  });

  it('ordinary names keep the plain key', async () => {
    expect(await runArgs('story')).toEqual({ story: '55.1' });
  });
});
