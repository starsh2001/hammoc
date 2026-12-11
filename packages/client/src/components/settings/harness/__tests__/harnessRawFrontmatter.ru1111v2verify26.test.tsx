/**
 * RU-11.1.1 v2 verify26 regression test — the command, agent and skill Raw editors read a
 * file's leading `---` block as YAML frontmatter, not as Markdown (new-A, verdict #43).
 * Plain `markdown()` parsed the opening `---` as a horizontal rule and the `key: value`
 * lines + closing `---` as a setext heading, so every frontmatter line was painted in
 * heading style. The test takes the extensions each editor hands its Raw CodeMirror, builds
 * a real editor state from them and reads the syntax tree (the languages are not mocked).
 *
 * RU-11.1.1 v2 verify27 new-A: the language is loaded lazily, so the test must wait for the
 * Raw render that actually carries it — not merely "a render with some extension" (the skill
 * editor hands over line wrapping before the language lands) and not under `waitFor`'s 1 s
 * default (the command/agent bundle arrives as a whole once Markdown + YAML are imported,
 * which takes longer under the pair-test load). The late-language cases hold the real loader
 * back past 1 s to pin both failure shapes deterministically.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react';
import { EditorState, type Extension } from '@codemirror/state';
import { ensureSyntaxTree, language } from '@codemirror/language';
import type {
  HarnessAgentCard,
  HarnessAgentReadResponse,
  HarnessCommandCard,
  HarnessCommandReadResponse,
  HarnessSkillCard,
  HarnessSkillReadResponse,
} from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ connected: true, emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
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

/** Every CodeMirror render: its text and the extensions it was given. */
const renders: Array<{ value: string; extensions: Extension[] }> = [];

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, extensions }: { value: string; extensions?: Extension[] }) => {
    renders.push({ value, extensions: extensions ?? [] });
    return <textarea data-testid="cm-mock" value={value} readOnly />;
  },
}));

vi.mock('../../../../services/api/harnessCommandsApi', () => ({
  listCommands: vi.fn().mockResolvedValue({ cards: [], malformed: [], paletteVisibleCount: 0 }),
  readCommand: vi.fn(),
  updateCommand: vi.fn(),
  deleteCommand: vi.fn(),
}));

vi.mock('../../../../services/api/harnessAgentsApi', () => ({
  listAgents: vi.fn().mockResolvedValue({ cards: [], malformed: [] }),
  readAgent: vi.fn(),
  updateAgent: vi.fn(),
  deleteAgent: vi.fn(),
}));

vi.mock('../../../../services/api/harnessSkillsApi', () => ({
  listSkills: vi.fn().mockResolvedValue({ cards: [], malformed: [] }),
  copySkill: vi.fn(),
  readSkill: vi.fn(),
  updateSkill: vi.fn(),
  readBundleFile: vi.fn(),
  writeBundleFile: vi.fn(),
}));

/** Holds the real language loader back by `delayMs` (0 = load as soon as asked). */
const languageDelay = vi.hoisted(() => ({ delayMs: 0 }));

vi.mock('../../../../utils/languageExtension', async (orig) => {
  const actual = await orig<typeof import('../../../../utils/languageExtension')>();
  return {
    ...actual,
    loadMarkdownLanguage: () => {
      const ms = languageDelay.delayMs;
      const gate = ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve();
      return gate.then(() => actual.loadMarkdownLanguage());
    },
  };
});

vi.mock('../../../../hooks/useSlashCommands', () => ({
  invalidateSlashCommandsCache: vi.fn(),
  SLASH_COMMANDS_CHANGED_EVENT: 'hammoc:slashCommandsChanged',
}));

import { readCommand } from '../../../../services/api/harnessCommandsApi';
import { readAgent } from '../../../../services/api/harnessAgentsApi';
import { readSkill } from '../../../../services/api/harnessSkillsApi';
import { CommandEditor } from '../CommandEditor';
import { AgentEditor } from '../AgentEditor';
import { SkillEditor } from '../SkillEditor';

/** How long a case may wait for the lazily loaded language (and the per-test timeout). */
const LANGUAGE_WAIT_MS = 10_000;
const TEST_TIMEOUT_MS = 20_000;
/** Past `waitFor`'s 1 s default — the delay the late-language cases hold the loader back by. */
const LATE_LANGUAGE_MS = 1_500;

/** Node names of the parse of `raw` under the extensions the Raw editor was given. */
async function rawTreeNodeNames(raw: string): Promise<Set<string>> {
  // The editor loads its language lazily — wait for the latest Raw render whose extensions
  // actually install a language (a render with only line wrapping does not count).
  const doc = raw.replace(/\r\n/g, '\n');
  let state: EditorState | null = null;
  await waitFor(
    () => {
      const hit = [...renders].reverse().find((r) => r.value.replace(/\r\n/g, '\n') === doc);
      expect(hit).toBeDefined();
      const candidate = EditorState.create({ doc: raw, extensions: hit!.extensions });
      expect(candidate.facet(language)).not.toBeNull();
      state = candidate;
    },
    { timeout: LANGUAGE_WAIT_MS },
  );
  const tree = ensureSyntaxTree(state!, state!.doc.length, 5000);
  expect(tree).not.toBeNull();
  const names = new Set<string>();
  tree!.iterate({ enter: (n) => { names.add(n.name); } });
  return names;
}

function expectFrontmatterParse(names: Set<string>) {
  expect(names.has('Frontmatter')).toBe(true);
  expect(names.has('Key')).toBe(true);
  expect([...names].filter((n) => /Heading|HorizontalRule/.test(n))).toEqual([]);
}

async function flush() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

const commandCard: HarnessCommandCard = {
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

const commandRead = (raw: string): HarnessCommandReadResponse => ({
  source: { scope: 'project', absoluteFile: commandCard.absoluteFile, projectSlug: 'slug', relativePath: 'foo.md', slashName: '/foo' },
  frontmatter: { description: 'x', model: 'y' },
  body: 'body line\n',
  raw,
  mtime: 'm0',
  isBmadMirror: false,
});

const agentCard: HarnessAgentCard = {
  scope: 'project',
  absoluteFile: '/p/.claude/agents/rev.md',
  projectSlug: 'slug',
  name: 'rev',
  description: 'Reviews.',
  model: 'sonnet',
  color: 'blue',
  toolsState: 'omitted',
  tools: [],
  hasExampleBlock: false,
  mtime: 'm0',
};

const AGENT_RAW = '---\nname: rev\ndescription: Reviews.\nmodel: sonnet\n---\nbody line\n';
const agentRead: HarnessAgentReadResponse = {
  source: { scope: 'project', absoluteFile: agentCard.absoluteFile, name: 'rev' },
  frontmatter: { name: 'rev', description: 'Reviews.', model: 'sonnet' },
  body: 'body line\n',
  raw: AGENT_RAW,
  mtime: 'm0',
  toolsState: 'omitted',
  hasExampleBlock: false,
};

const skillCard: HarnessSkillCard = {
  name: 'demo',
  description: 'demo desc',
  sources: [
    {
      scope: 'user',
      absoluteRoot: '/u/skills/demo',
      frontmatter: { name: 'demo', description: 'demo desc' },
      skillMdMtime: 'm0',
    },
  ],
  activeScope: 'user',
};

const SKILL_RAW = '---\nname: demo\ndescription: demo desc\n---\nbody line\n';
const skillRead: HarnessSkillReadResponse = {
  source: { scope: 'user', absoluteRoot: '/u/skills/demo' },
  frontmatter: { name: 'demo', description: 'demo desc' },
  body: 'body line\n',
  raw: SKILL_RAW,
  bundleCounts: { references: 0, examples: 0, scripts: 0, assets: 0 },
  skillMdMtime: 'm0',
  bundleEntries: [],
  truncatedAtDepth: false,
};

const COMMAND_LF = '---\ndescription: x\nmodel: y\n---\nbody line\n';
const COMMAND_CRLF = '---\r\ndescription: x\r\nmodel: y\r\n---\r\nbody line\r\n';

async function commandRawNames(raw: string, read: HarnessCommandReadResponse = commandRead(raw)) {
  vi.mocked(readCommand).mockResolvedValue(read);
  await act(async () => {
    render(<CommandEditor card={commandCard} projectSlug="slug" onClose={() => {}} />);
    await flush();
  });
  fireEvent.click(await screen.findByTestId('cmd-mode-raw'));
  return rawTreeNodeNames(raw);
}

async function agentRawNames() {
  vi.mocked(readAgent).mockResolvedValue(agentRead);
  await act(async () => {
    render(<AgentEditor card={agentCard} projectSlug="slug" onClose={() => {}} />);
    await flush();
  });
  fireEvent.click(await screen.findByTestId('agent-mode-raw'));
  return rawTreeNodeNames(AGENT_RAW);
}

async function skillRawNames() {
  vi.mocked(readSkill).mockResolvedValue(skillRead);
  await act(async () => {
    render(<SkillEditor card={skillCard} projectSlug="slug" onClose={() => {}} />);
    await flush();
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Raw' }));
  return rawTreeNodeNames(SKILL_RAW);
}

describe('harness Raw editors — RU-11.1.1 v2 verify26 new-A (#43)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    renders.length = 0;
    languageDelay.delayMs = 0;
  });

  it.each([
    ['LF', COMMAND_LF],
    ['CRLF', COMMAND_CRLF],
  ])('command Raw (%s) parses the frontmatter as YAML, not as a setext heading', async (_label, raw) => {
    expectFrontmatterParse(await commandRawNames(raw));
  }, TEST_TIMEOUT_MS);

  it('agent Raw parses the frontmatter as YAML, not as a setext heading', async () => {
    expectFrontmatterParse(await agentRawNames());
  }, TEST_TIMEOUT_MS);

  it('skill Raw parses the frontmatter as YAML, not as a setext heading', async () => {
    expectFrontmatterParse(await skillRawNames());
  }, TEST_TIMEOUT_MS);

  it('a body with no frontmatter still parses as Markdown', async () => {
    const raw = '# Title\n\nbody line\n';
    const names = await commandRawNames(raw, { ...commandRead(raw), frontmatter: {}, body: raw });
    expect(names.has('ATXHeading1')).toBe(true);
    expect(names.has('Frontmatter')).toBe(false);
  }, TEST_TIMEOUT_MS);
});

describe('harness Raw editors — language lands late (RU-11.1.1 v2 verify27 new-A)', () => {
  // The Raw button is pressed before the language has loaded; the parse must still come
  // from the render that carries it, however long the load takes.
  beforeEach(() => {
    vi.clearAllMocks();
    renders.length = 0;
    languageDelay.delayMs = LATE_LANGUAGE_MS;
  });

  it('command Raw waits past 1 s for the extension bundle', async () => {
    expectFrontmatterParse(await commandRawNames(COMMAND_LF));
  }, TEST_TIMEOUT_MS);

  it('skill Raw does not settle for the line-wrapping-only render before the language', async () => {
    expectFrontmatterParse(await skillRawNames());
  }, TEST_TIMEOUT_MS);
});
