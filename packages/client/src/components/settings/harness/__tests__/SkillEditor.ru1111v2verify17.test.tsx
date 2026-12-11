/**
 * RU-11.1.1 v2 verify17 regression test — SkillEditor: the plugin read-only band names the card's
 * ⋮ Override-clone only when the picked plugin copy is the card's active source (the one the ⋮
 * menu builds its actions from). Cards are shaped the way the server merges them: sources sorted
 * project → user → plugin, `activeScope` = the first (new-A′).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import type { HarnessSkillCard, HarnessSkillReadResponse, HarnessSkillSource } from '@hammoc/shared';

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) =>
        opts && Object.keys(opts).some((k) => k !== 'defaultValue') ? `${key}|${JSON.stringify(opts)}` : key,
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value }: { value: string }) => <textarea data-testid="cm-mock" value={value} readOnly />,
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

import { readSkill } from '../../../../services/api/harnessSkillsApi';
import { SkillEditor } from '../SkillEditor';

const src = (scope: HarnessSkillSource['scope'], pluginKey?: string): HarnessSkillSource => ({
  scope,
  ...(pluginKey ? { pluginKey } : {}),
  absoluteRoot: `/${scope}/${pluginKey ?? ''}/skills/demo`,
  frontmatter: { name: 'demo', description: 'demo desc' },
  skillMdMtime: 'm0',
});

const cardOf = (sources: HarnessSkillSource[]): HarnessSkillCard => ({
  name: 'demo',
  description: 'demo desc',
  sources,
  activeScope: sources[0].scope,
});

const readResponse = (scope: HarnessSkillSource['scope']): HarnessSkillReadResponse => ({
  source: { scope, absoluteRoot: `/${scope}/skills/demo` },
  frontmatter: { name: 'demo', description: 'demo desc' },
  body: 'body0',
  raw: '---\nname: demo\ndescription: demo desc\n---\nbody0',
  bundleCounts: { references: 0, examples: 0, scripts: 0, assets: 0 },
  skillMdMtime: 'm0',
  bundleEntries: [],
  truncatedAtDepth: false,
});

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

async function openAndPick(card: HarnessSkillCard, pickValue?: string) {
  await act(async () => {
    render(<SkillEditor card={card} projectSlug="slug" onClose={() => {}} />);
    await flush();
  });
  await screen.findByLabelText('harness.skill.editor.frontmatter.description');
  if (pickValue) {
    await act(async () => {
      fireEvent.change(screen.getByRole('combobox'), { target: { value: pickValue } });
      await flush();
    });
  }
}

const bandText = () =>
  screen
    .queryAllByRole('alert')
    .map((el) => el.textContent ?? '')
    .find((text) => text.startsWith('harness.skill.editor.pluginReadOnly'));

describe('SkillEditor — RU-11.1.1 v2 verify17', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(readSkill).mockImplementation(async (_name, params) => readResponse(params.scope));
  });

  it('new-A′: plugin copy behind a project override points at the project source in the picker, not Override-clone', async () => {
    await openAndPick(cardOf([src('project'), src('plugin', 'pk@m')]), 'plugin#pk@m');
    const text = bandText();
    expect(text).toBeDefined();
    expect(text).toContain('harness.skill.editor.pluginReadOnlyShadowed');
    expect(text).toContain('harness.skill.scopeBadge.project');
  });

  it('new-A′: plugin copy behind a global override points at the global source', async () => {
    await openAndPick(cardOf([src('user'), src('plugin', 'pk@m')]), 'plugin#pk@m');
    const text = bandText();
    expect(text).toContain('harness.skill.editor.pluginReadOnlyShadowed');
    expect(text).toContain('harness.skill.scopeBadge.user');
  });

  it('new-A′: a second plugin copy says Override-clone copies the active plugin copy', async () => {
    await openAndPick(cardOf([src('plugin', 'first@m'), src('plugin', 'second@m')]), 'plugin#second@m');
    const text = bandText();
    expect(text).toContain('harness.skill.editor.pluginReadOnlyOtherPlugin');
    expect(text).toContain('first@m');
  });

  it('control: the active plugin copy keeps the Override-clone band', async () => {
    await openAndPick(cardOf([src('plugin', 'first@m'), src('plugin', 'second@m')]));
    expect(bandText()).toBe('harness.skill.editor.pluginReadOnly');
  });
});
