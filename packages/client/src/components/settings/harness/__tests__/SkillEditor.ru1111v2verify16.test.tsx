/**
 * RU-11.1.1 v2 verify16 regression test — SkillEditor: a plugin-provided source is read-only,
 * and the editor says so (and where to edit) instead of leaving editors that silently ignore
 * keys. The band follows the source picker (new-D).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import type { HarnessSkillCard, HarnessSkillReadResponse } from '@hammoc/shared';

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key,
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

const card: HarnessSkillCard = {
  name: 'demo',
  description: 'demo desc',
  sources: [
    {
      scope: 'plugin',
      pluginKey: 'pk@m',
      absoluteRoot: '/plug/skills/demo',
      frontmatter: { name: 'demo', description: 'demo desc' },
      skillMdMtime: 'm0',
    },
    {
      scope: 'user',
      absoluteRoot: '/u/skills/demo',
      frontmatter: { name: 'demo', description: 'demo desc' },
      skillMdMtime: 'm0',
    },
  ],
  activeScope: 'plugin',
};

const readOf = (scope: 'plugin' | 'user'): HarnessSkillReadResponse => ({
  source: { scope, absoluteRoot: scope === 'plugin' ? '/plug/skills/demo' : '/u/skills/demo' },
  frontmatter: { name: 'demo', description: 'demo desc' },
  body: 'body0',
  raw: '---\nname: demo\ndescription: demo desc\n---\nbody0',
  bundleCounts: { references: 0, examples: 0, scripts: 0, assets: 0 },
  skillMdMtime: 'm0',
  bundleEntries: [],
  truncatedAtDepth: false,
});

const band = () => screen.queryByText('harness.skill.editor.pluginReadOnly');

describe('SkillEditor — RU-11.1.1 v2 verify16', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(readSkill).mockImplementation(async (_name, params) => readOf(params.scope === 'plugin' ? 'plugin' : 'user'));
  });

  it('new-D: a plugin source shows the read-only band; switching to a writable source hides it', async () => {
    await act(async () => {
      render(<SkillEditor card={card} projectSlug="slug" onClose={() => {}} />);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    });
    await screen.findByLabelText('harness.skill.editor.frontmatter.description');
    expect(band()).toBeInTheDocument();
    expect(band()!.closest('[role="alert"]')).not.toBeNull();

    await act(async () => {
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'user#' } });
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    });
    expect(band()).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'plugin#pk@m' } });
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    });
    expect(band()).toBeInTheDocument();
  });
});
