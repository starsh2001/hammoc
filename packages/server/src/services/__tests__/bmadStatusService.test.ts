/**
 * BMad Status Service Tests
 * [Source: Story 12.1 - Task 5.1]
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'path';

const mockReadFile = vi.fn();
const mockReaddir = vi.fn();
const mockStat = vi.fn();

// lstat answers from the stat mock (no symbolic links in these fixtures);
// realpath is the identity (no links, so every path is its own real path).
const mockLstat = async (...args: unknown[]) => ({ isSymbolicLink: () => false, ...(await mockStat(...args)) });
const mockRealpath = async (p: string) => p;

vi.mock('fs/promises', () => ({
  default: {
    readFile: (...args: unknown[]) => mockReadFile(...args),
    readdir: (...args: unknown[]) => mockReaddir(...args),
    stat: (...args: unknown[]) => mockStat(...args),
    lstat: (...args: unknown[]) => mockLstat(...args),
    realpath: (p: string) => mockRealpath(p),
  },
  readFile: (...args: unknown[]) => mockReadFile(...args),
  readdir: (...args: unknown[]) => mockReaddir(...args),
  stat: (...args: unknown[]) => mockStat(...args),
  lstat: (...args: unknown[]) => mockLstat(...args),
  realpath: (p: string) => mockRealpath(p),
}));

vi.mock('js-yaml', () => ({
  default: {
    load: vi.fn(),
  },
}));

import { bmadStatusService } from '../bmadStatusService.js';
import { getMethodologyStatusProvider } from '../methodologyStatusProvider.js';
import yaml from 'js-yaml';

const PROJECT_ROOT = '/test/project';

function makeEnoent(message = 'ENOENT'): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(message);
  err.code = 'ENOENT';
  return err;
}

const VALID_CONFIG_YAML = `
prd:
  prdFile: docs/prd.md
  prdSharded: true
  prdShardedLocation: docs/prd
  epicFilePattern: "epic-{n}*.md"
architecture:
  architectureFile: docs/architecture.md
  architectureSharded: true
  architectureShardedLocation: docs/architecture
devStoryLocation: docs/stories
qa:
  qaLocation: docs/qa
`;

const VALID_CONFIG_PARSED = {
  prd: {
    prdFile: 'docs/prd.md',
    prdSharded: true,
    prdShardedLocation: 'docs/prd',
    epicFilePattern: 'epic-{n}*.md',
  },
  architecture: {
    architectureFile: 'docs/architecture.md',
    architectureSharded: true,
    architectureShardedLocation: 'docs/architecture',
  },
  devStoryLocation: 'docs/stories',
  qa: {
    qaLocation: 'docs/qa',
  },
};

/**
 * Serve the given content for any story-file read (files under docs/stories).
 * Story meta/markers are extracted from a single fs.readFile of the story file,
 * so this layers on top of the per-test mockReadFile implementation.
 */
function setupStoryContentMock(content: string) {
  const prev = mockReadFile.getMockImplementation();
  const storiesDir = path.join(PROJECT_ROOT, 'docs/stories');
  mockReadFile.mockImplementation(async (filePath: string, ...rest: unknown[]) => {
    if (typeof filePath === 'string' && filePath.startsWith(storiesDir + path.sep)) {
      return content;
    }
    if (prev) return prev(filePath, ...rest);
    throw makeEnoent();
  });
}

describe('bmadStatusService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // TC-BS-1: BMad 프로젝트가 아니면 NOT_BMAD_PROJECT 에러를 throw한다
  it('throws NOT_BMAD_PROJECT when core-config.yaml not found', async () => {
    mockReadFile.mockRejectedValue(makeEnoent());

    await expect(bmadStatusService.scanProject(PROJECT_ROOT)).rejects.toMatchObject({
      code: 'NOT_BMAD_PROJECT',
    });
  });

  // TC-BS-2: core-config.yaml을 파싱하여 config 필드를 반환한다
  it('parses core-config.yaml and returns config fields', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue(VALID_CONFIG_PARSED);
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      throw makeEnoent();
    });
    mockStat.mockRejectedValue(makeEnoent());
    mockReaddir.mockRejectedValue(makeEnoent());

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.config).toEqual({
      prdFile: 'docs/prd.md',
      prdSharded: true,
      prdShardedLocation: 'docs/prd',
      epicFilePattern: 'epic-{n}*.md',
      architectureFile: 'docs/architecture.md',
      architectureSharded: true,
      architectureShardedLocation: 'docs/architecture',
      devStoryLocation: 'docs/stories',
      qaLocation: 'docs/qa',
    });
  });

  // TC-BS-3: 잘못된 YAML이면 CONFIG_PARSE_ERROR 에러를 throw한다
  it('throws CONFIG_PARSE_ERROR for invalid YAML', async () => {
    mockReadFile.mockResolvedValue('invalid: yaml: [');
    (yaml.load as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('YAML parse error');
    });

    await expect(bmadStatusService.scanProject(PROJECT_ROOT)).rejects.toMatchObject({
      code: 'CONFIG_PARSE_ERROR',
    });
  });

  // Empty / comment-only / scalar / sequence YAML parses WITHOUT throwing
  // (js-yaml returns undefined/null/primitive/array) — those must classify as
  // CONFIG_PARSE_ERROR too, not escape as a TypeError on the property reads
  // (which the controller would misreport as a generic SCAN_ERROR).
  it('throws CONFIG_PARSE_ERROR for non-mapping YAML (empty, null, scalar, sequence)', async () => {
    mockReadFile.mockResolvedValue('');
    for (const doc of [undefined, null, 'just a string', ['a', 'b']]) {
      (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue(doc);
      await expect(bmadStatusService.scanProject(PROJECT_ROOT)).rejects.toMatchObject({
        code: 'CONFIG_PARSE_ERROR',
      });
    }
  });

  // TC-BS-4: PRD 파일 존재 여부를 확인한다 — 존재하는 경우
  it('reports PRD as existing when path is found', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue({
      prd: { prdFile: 'docs/prd.md', prdSharded: false },
      architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
    });
    mockReadFile.mockResolvedValue(VALID_CONFIG_YAML);
    mockStat.mockImplementation(async (p: string) => {
      if (p === path.join(PROJECT_ROOT, 'docs/prd.md')) return { isFile: () => true };
      if (p === path.join(PROJECT_ROOT, 'docs/architecture.md')) return { isFile: () => true };
      throw makeEnoent();
    });
    mockReaddir.mockRejectedValue(makeEnoent());

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.documents.prd).toEqual({ exists: true, path: 'docs/prd.md' });
  });

  // TC-BS-5: PRD 파일 존재 여부를 확인한다 — 미존재하는 경우
  it('reports PRD as not existing when path is not found', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue({
      prd: { prdFile: 'docs/prd.md', prdSharded: false },
      architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
    });
    mockReadFile.mockResolvedValue(VALID_CONFIG_YAML);
    mockStat.mockRejectedValue(makeEnoent());
    mockReaddir.mockRejectedValue(makeEnoent());

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.documents.prd).toEqual({ exists: false, path: 'docs/prd.md' });
  });

  // TC-BS-6: Architecture 파일 존재 여부를 확인한다
  it('checks architecture document existence correctly', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue({
      prd: { prdFile: 'docs/prd.md', prdSharded: false },
      architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
    });
    mockReadFile.mockResolvedValue(VALID_CONFIG_YAML);
    mockStat.mockImplementation(async (p: string) => {
      if (p === path.join(PROJECT_ROOT, 'docs/architecture.md')) return {};
      throw makeEnoent();
    });
    mockReaddir.mockRejectedValue(makeEnoent());

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.documents.architecture).toEqual({
      exists: true,
      path: 'docs/architecture.md',
    });
  });

  // TC-BS-7: 샤딩된 PRD의 경우 디렉토리로 존재 확인한다
  it('checks sharded PRD as directory existence', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue(VALID_CONFIG_PARSED);
    mockReadFile.mockResolvedValue(VALID_CONFIG_YAML);
    mockStat.mockImplementation(async (p: string) => {
      if (p === path.join(PROJECT_ROOT, 'docs/prd')) return { isDirectory: () => true };
      if (p === path.join(PROJECT_ROOT, 'docs/architecture')) return { isDirectory: () => true };
      throw makeEnoent();
    });
    mockReaddir.mockRejectedValue(makeEnoent());

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.documents.prd).toEqual({
      exists: true, path: 'docs/prd.md', sharded: true, shardedPath: 'docs/prd',
    });
    expect(result.documents.architecture).toEqual({
      exists: true, path: 'docs/architecture.md', sharded: true, shardedPath: 'docs/architecture',
    });
  });

  // TC-BS-8: 보조 문서 (stories, qa) 파일 수를 반환한다
  it('returns auxiliary document file counts', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue({
      prd: { prdFile: 'docs/prd.md', prdSharded: false },
      architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
      devStoryLocation: 'docs/stories',
      qa: { qaLocation: 'docs/qa' },
    });
    mockReadFile.mockResolvedValue(VALID_CONFIG_YAML);
    // stat: core docs don't exist, but files inside aux dirs are regular files
    const storyDir = path.join(PROJECT_ROOT, 'docs/stories');
    const qaDir = path.join(PROJECT_ROOT, 'docs/qa');
    mockStat.mockImplementation(async (p: string) => {
      // Files inside stories/qa directories are regular files
      if (p.startsWith(storyDir + path.sep) || p.startsWith(qaDir + path.sep)) {
        return { isDirectory: () => false };
      }
      throw makeEnoent();
    });
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === storyDir) return ['1.1.story.md', '1.2.story.md', 'notes.txt'];
      if (dir === qaDir) return ['qa-report.md', 'qa-log.md'];
      throw makeEnoent();
    });

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.auxiliaryDocuments).toEqual([
      { type: 'stories', path: 'docs/stories', fileCount: 2, files: [{ name: '1.1.story.md' }, { name: '1.2.story.md' }] },
      { type: 'qa', path: 'docs/qa', fileCount: 2, files: [{ name: 'qa-log.md' }, { name: 'qa-report.md' }] },
    ]);
  });

  // TC-BS-9: 보조 문서 디렉토리가 없으면 fileCount 0을 반환한다
  it('returns fileCount 0 when auxiliary directories do not exist', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue({
      prd: { prdFile: 'docs/prd.md', prdSharded: false },
      architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
      devStoryLocation: 'docs/stories',
      qa: { qaLocation: 'docs/qa' },
    });
    mockReadFile.mockResolvedValue(VALID_CONFIG_YAML);
    mockStat.mockRejectedValue(makeEnoent());
    mockReaddir.mockRejectedValue(makeEnoent());

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.auxiliaryDocuments).toEqual([
      { type: 'stories', path: 'docs/stories', fileCount: 0 },
      { type: 'qa', path: 'docs/qa', fileCount: 0 },
    ]);
  });

  // TC-BS-10: 스토리 파일을 에픽별로 그룹핑하여 반환한다
  it('groups story files by epic number', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue({
      prd: { prdFile: 'docs/prd.md', prdSharded: false },
      architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
      devStoryLocation: 'docs/stories',
    });
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      if (filePath.includes('prd.md'))
        return '## Epic 1: Foundation\n\n## Epic 2: Auth\n';
      throw makeEnoent();
    });
    mockStat.mockRejectedValue(makeEnoent());
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === path.join(PROJECT_ROOT, 'docs/stories'))
        return ['1.1.story.md', '1.2.story.md', '2.1.story.md'];
      throw makeEnoent();
    });

    // Mock extractStoryStatus via open
    setupStoryContentMock('# Story\n\n## Status\n\nDone\n');

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.epics.length).toBe(2);
    expect(result.epics[0].number).toBe(1);
    expect(result.epics[0].name).toBe('Foundation');
    expect(result.epics[0].stories.length).toBe(2);
    expect(result.epics[1].number).toBe(2);
    expect(result.epics[1].name).toBe('Auth');
    expect(result.epics[1].stories.length).toBe(1);
  });

  // TC-BS-11: 각 스토리 파일에서 Status 필드를 추출한다
  it('extracts Status field from story files', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue({
      prd: { prdFile: 'docs/prd.md', prdSharded: false },
      architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
      devStoryLocation: 'docs/stories',
    });
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      if (filePath.includes('prd.md')) return '## Epic 1: Foundation\n';
      throw makeEnoent();
    });
    mockStat.mockRejectedValue(makeEnoent());
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === path.join(PROJECT_ROOT, 'docs/stories')) return ['1.1.story.md'];
      throw makeEnoent();
    });

    setupStoryContentMock('# Story 1.1\n\n## Status\n\nApproved\n');

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.epics[0].stories[0].status).toBe('Approved');
  });

  // TC-BS-11b: 다중 단어 Status를 올바르게 추출한다
  it('extracts multi-word Status like "Ready for Review"', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue({
      prd: { prdFile: 'docs/prd.md', prdSharded: false },
      architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
      devStoryLocation: 'docs/stories',
    });
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      if (filePath.includes('prd.md')) return '## Epic 1: Foundation\n';
      throw makeEnoent();
    });
    mockStat.mockRejectedValue(makeEnoent());
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === path.join(PROJECT_ROOT, 'docs/stories')) return ['1.1.story.md'];
      throw makeEnoent();
    });

    setupStoryContentMock('# Story 1.1\n\n## Status\n\nReady for Review\n');

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.epics[0].stories[0].status).toBe('Ready for Review');
  });

  // TC-BS-12: Status를 찾지 못하면 'Unknown'을 반환한다
  it('returns Unknown when Status field is not found', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue({
      prd: { prdFile: 'docs/prd.md', prdSharded: false },
      architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
      devStoryLocation: 'docs/stories',
    });
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      if (filePath.includes('prd.md')) return '## Epic 1: Foundation\n';
      throw makeEnoent();
    });
    mockStat.mockRejectedValue(makeEnoent());
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === path.join(PROJECT_ROOT, 'docs/stories')) return ['1.1.story.md'];
      throw makeEnoent();
    });

    setupStoryContentMock('# Story without status section\nSome content\n');

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.epics[0].stories[0].status).toBe('Unknown');
  });

  // TC-BS-12b: Long blockquote with the word "Status" must not shadow the
  // real ## Status heading further down (regression for Story 30.3 where
  // a multi-paragraph Korean "status journey" note pushed the heading
  // past the old 500-byte read window).
  it('reads past a long blockquote that mentions Status before the heading', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue({
      prd: { prdFile: 'docs/prd.md', prdSharded: false },
      architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
      devStoryLocation: 'docs/stories',
    });
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      if (filePath.includes('prd.md')) return '## Epic 30: Harness\n';
      throw makeEnoent();
    });
    mockStat.mockRejectedValue(makeEnoent());
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === path.join(PROJECT_ROOT, 'docs/stories')) return ['30.3.story.md'];
      throw makeEnoent();
    });

    // Quote line ~600 bytes in UTF-8 (Korean chars are 3 bytes each)
    // and contains the literal word "Status" to verify the regex does
    // not match content inside `>` blockquotes.
    const journeyNote =
      '한국어로 작성된 매우 긴 Status journey 주석 — '.repeat(20);
    const content =
      '# Story 30.3: 하네스 Export/Import 번들\n\n' +
      `> **Status journey** — ${journeyNote}\n\n` +
      '## Status\n\nApproved\n\n## Story\n';
    setupStoryContentMock(content);

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.epics[0].stories[0].status).toBe('Approved');
    expect(result.epics[0].stories[0].title).toBe('하네스 Export/Import 번들');
  });

  // TC-BS-13: monolithic PRD에서 에픽 이름을 추출한다
  it('extracts epic names from monolithic PRD', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue({
      prd: { prdFile: 'docs/prd.md', prdSharded: false },
      architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
      devStoryLocation: 'docs/stories',
    });
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      if (filePath.includes('prd.md'))
        return '## Epic 1: Foundation\n\n### Epic 2: Authentication\n\n## Epic 3: Dashboard\n';
      throw makeEnoent();
    });
    mockStat.mockRejectedValue(makeEnoent());
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === path.join(PROJECT_ROOT, 'docs/stories')) return [];
      throw makeEnoent();
    });

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.epics).toEqual([
      { number: 1, name: 'Foundation', stories: [], filePath: 'docs/prd.md' },
      { number: 2, name: 'Authentication', stories: [], filePath: 'docs/prd.md' },
      { number: 3, name: 'Dashboard', stories: [], filePath: 'docs/prd.md' },
    ]);
  });

  // TC-BS-15: Sharded PRD Step 1 — epicFilePattern으로 개별 에픽 파일을 매칭한다
  it('discovers epics from sharded PRD using epicFilePattern (Step 1)', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue(VALID_CONFIG_PARSED);
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      if (filePath.endsWith('epic-1-foundation.md'))
        return '# Epic 1: Foundation & Core Infrastructure\n\nSome content';
      if (filePath.endsWith('epic-2-auth.md'))
        return '## Epic 2: Authentication\n\nAuth details';
      throw makeEnoent();
    });
    mockStat.mockRejectedValue(makeEnoent());
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === path.join(PROJECT_ROOT, 'docs/prd'))
        return ['epic-1-foundation.md', 'epic-2-auth.md', 'index.md', 'overview.md'];
      if (dir === path.join(PROJECT_ROOT, 'docs/stories')) return [];
      throw makeEnoent();
    });

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.epics.length).toBe(2);
    expect(result.epics[0]).toEqual({ number: 1, name: 'Foundation & Core Infrastructure', stories: [], filePath: 'docs/prd/epic-1-foundation.md' });
    expect(result.epics[1]).toEqual({ number: 2, name: 'Authentication', stories: [], filePath: 'docs/prd/epic-2-auth.md' });
  });

  // TC-BS-16: Sharded PRD Step 2 — epicFilePattern 매칭 실패 시 전체 .md 스캔 폴백
  it('falls back to scanning all .md files when epicFilePattern matches nothing (Step 2)', async () => {
    // Config has epicFilePattern but no files match it
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue({
      prd: {
        prdFile: 'docs/prd.md',
        prdSharded: true,
        prdShardedLocation: 'docs/prd',
        epicFilePattern: 'epic-{n}*.md', // pattern exists but no epic-N files
      },
      architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
      devStoryLocation: 'docs/stories',
    });
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      // No epic-N*.md files, but 6-epic-details.md contains epic headers
      if (filePath.endsWith('6-epic-details.md'))
        return '## Epic 1: Foundation\n\nContent\n\n## Epic 2: Authentication\n\nMore content\n';
      if (filePath.endsWith('index.md')) return '# PRD Index\nNo epic headers here\n';
      throw makeEnoent();
    });
    mockStat.mockRejectedValue(makeEnoent());
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === path.join(PROJECT_ROOT, 'docs/prd'))
        return ['index.md', '6-epic-details.md'];
      if (dir === path.join(PROJECT_ROOT, 'docs/stories')) return [];
      throw makeEnoent();
    });

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.epics.length).toBe(2);
    expect(result.epics[0]).toEqual({ number: 1, name: 'Foundation', stories: [], filePath: 'docs/prd/6-epic-details.md' });
    expect(result.epics[1]).toEqual({ number: 2, name: 'Authentication', stories: [], filePath: 'docs/prd/6-epic-details.md' });
  });

  // TC-BS-13b: 3-세그먼트 패치 번호(예: 28.0.5) 스토리에 대해 QA 게이트를 매칭한다
  // Inserted prerequisite stories use {epic}.{story}.{patch} naming (e.g. 28.0.5)
  // and gate files use the same prefix (28.0.5-{slug}.yml).
  it('matches QA gate for patch-versioned story files (e.g. 28.0.5)', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockImplementation((content: string) => {
      if (typeof content === 'string' && content.includes('gate:')) {
        // Gate YAML payload
        return { gate: 'PASS', story: '28.0.5' };
      }
      return {
        prd: { prdFile: 'docs/prd.md', prdSharded: false },
        architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
        devStoryLocation: 'docs/stories',
        qa: { qaLocation: 'docs/qa' },
      };
    });
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      if (filePath.includes('prd.md')) return '## Epic 28: Harness Workbench\n';
      if (filePath.endsWith('28.0.5-harness-filesystem.yml')) {
        return 'schema: 1\nstory: \'28.0.5\'\ngate: PASS\n';
      }
      throw makeEnoent();
    });
    mockStat.mockImplementation(async (p: string) => {
      if (p.endsWith('28.0.5-harness-filesystem.yml')) return { mtimeMs: 1000 };
      throw makeEnoent();
    });
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === path.join(PROJECT_ROOT, 'docs/stories')) return ['28.0.5.story.md'];
      if (dir === path.join(PROJECT_ROOT, 'docs/qa', 'gates')) return ['28.0.5-harness-filesystem.yml'];
      throw makeEnoent();
    });
    setupStoryContentMock('# Story 28.0.5: Harness filesystem\n\n## Status\n\nReady for Review\n');

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    const epic28 = result.epics.find((e) => e.number === 28);
    expect(epic28).toBeDefined();
    expect(epic28!.stories).toHaveLength(1);
    expect(epic28!.stories[0].file).toBe('28.0.5.story.md');
    expect(epic28!.stories[0].status).toBe('Ready for Review');
    // The title drops the whole three-part number, not just "28.0"
    expect(epic28!.stories[0].title).toBe('Harness filesystem');
    // Without the patch-segment regex fix, gateResult would be undefined here
    expect(epic28!.stories[0].gateResult).toBe('PASS');
  });

  // TC-BS-13c: 스토리 파일이 gate 보다 더 늦게 수정돼도 (예: review-story 가 gate 를
  // 먼저 쓰고 스토리의 QA Results 를 나중에 append) gateResult 는 정상 인식된다.
  // 과거엔 이 mtime 역전을 'Dev 가 fix 함' 으로 오판해 추천이 어긋났으나, 이제 mtime
  // 추측을 하지 않고 gateResult 만 보고한다 (회귀 방지).
  it('still reports gateResult when story file mtime > gate file mtime (no staleness inference)', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockImplementation((content: string) => {
      if (typeof content === 'string' && content.includes('gate:')) {
        return { gate: 'CONCERNS', story: '1.1' };
      }
      return {
        prd: { prdFile: 'docs/prd.md', prdSharded: false },
        architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
        devStoryLocation: 'docs/stories',
        qa: { qaLocation: 'docs/qa' },
      };
    });
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      if (filePath.includes('prd.md')) return '## Epic 1: Foundation\n';
      if (filePath.endsWith('1.1-foo.yml')) {
        return 'schema: 1\nstory: \'1.1\'\ngate: CONCERNS\n';
      }
      throw makeEnoent();
    });
    mockStat.mockImplementation(async (p: string) => {
      if (p.endsWith('1.1-foo.yml')) return { mtimeMs: 1000 }; // gate written at T=1000
      if (p.endsWith('1.1.story.md')) return { mtimeMs: 2000 }; // story edited at T=2000 (Dev applied fixes after)
      throw makeEnoent();
    });
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === path.join(PROJECT_ROOT, 'docs/stories')) return ['1.1.story.md'];
      if (dir === path.join(PROJECT_ROOT, 'docs/qa', 'gates')) return ['1.1-foo.yml'];
      throw makeEnoent();
    });
    setupStoryContentMock('# Story 1.1\n\n## Status\n\nReady for Review\n');

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    const epic1 = result.epics.find((e) => e.number === 1);
    expect(epic1!.stories[0].gateResult).toBe('CONCERNS');
  });

  // TC-BS-13d: an 'applied' qa-fix marker matching the current gate's `updated`
  // sets gateFixState='applied' (Dev addressed THIS gate, re-review pending).
  it("sets gateFixState='applied' when an applied marker matches the current gate", async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockImplementation((content: string) => {
      if (typeof content === 'string' && content.includes('gate:')) {
        return { gate: 'CONCERNS', story: '1.1', updated: '2026-06-01T10:00:00Z' };
      }
      return {
        prd: { prdFile: 'docs/prd.md', prdSharded: false },
        architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
        devStoryLocation: 'docs/stories',
        qa: { qaLocation: 'docs/qa' },
      };
    });
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      if (filePath.includes('prd.md')) return '## Epic 1: Foundation\n';
      if (filePath.endsWith('1.1-foo.yml')) return "schema: 1\nstory: '1.1'\ngate: CONCERNS\nupdated: '2026-06-01T10:00:00Z'\n";
      if (filePath.endsWith('1.1.story.md')) {
        return '# Story 1.1\n\n## Status\n\nReady for Review\n\n## Dev Agent Record\n\n<!-- hammoc:qa-fix gate="2026-06-01T10:00:00Z" applied="true" -->\n';
      }
      throw makeEnoent();
    });
    mockStat.mockImplementation(async (p: string) => {
      if (p.endsWith('1.1-foo.yml')) return { mtimeMs: 1000 };
      if (p.endsWith('1.1.story.md')) return { mtimeMs: 1000 };
      throw makeEnoent();
    });
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === path.join(PROJECT_ROOT, 'docs/stories')) return ['1.1.story.md'];
      if (dir === path.join(PROJECT_ROOT, 'docs/qa', 'gates')) return ['1.1-foo.yml'];
      throw makeEnoent();
    });
    const result = await bmadStatusService.scanProject(PROJECT_ROOT);
    const epic1 = result.epics.find((e) => e.number === 1);
    expect(epic1!.stories[0].gateResult).toBe('CONCERNS');
    expect(epic1!.stories[0].gateFixState).toBe('applied');
  });

  // TC-BS-13e: a 'needed' marker (QA flagged the gate) matching the current gate
  // sets gateFixState='needed' (not yet addressed → apply fixes).
  it("sets gateFixState='needed' when a needed marker matches the current gate", async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockImplementation((content: string) => {
      if (typeof content === 'string' && content.includes('gate:')) {
        return { gate: 'CONCERNS', story: '1.1', updated: '2026-06-01T10:00:00Z' };
      }
      return {
        prd: { prdFile: 'docs/prd.md', prdSharded: false },
        architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
        devStoryLocation: 'docs/stories',
        qa: { qaLocation: 'docs/qa' },
      };
    });
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      if (filePath.includes('prd.md')) return '## Epic 1: Foundation\n';
      if (filePath.endsWith('1.1-foo.yml')) return "schema: 1\nstory: '1.1'\ngate: CONCERNS\nupdated: '2026-06-01T10:00:00Z'\n";
      if (filePath.endsWith('1.1.story.md')) {
        return '# Story 1.1\n\n## Status\n\nReady for Review\n\n## QA Results\n\n<!-- hammoc:qa-fix gate="2026-06-01T10:00:00Z" applied="false" -->\n';
      }
      throw makeEnoent();
    });
    mockStat.mockImplementation(async (p: string) => {
      if (p.endsWith('1.1-foo.yml')) return { mtimeMs: 1000 };
      if (p.endsWith('1.1.story.md')) return { mtimeMs: 1000 };
      throw makeEnoent();
    });
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === path.join(PROJECT_ROOT, 'docs/stories')) return ['1.1.story.md'];
      if (dir === path.join(PROJECT_ROOT, 'docs/qa', 'gates')) return ['1.1-foo.yml'];
      throw makeEnoent();
    });
    const result = await bmadStatusService.scanProject(PROJECT_ROOT);
    const epic1 = result.epics.find((e) => e.number === 1);
    expect(epic1!.stories[0].gateResult).toBe('CONCERNS');
    expect(epic1!.stories[0].gateFixState).toBe('needed');
  });

  // TC-BS-13f: a marker pointing at a DIFFERENT gate id (a previous review) does
  // NOT set gateFixState — the current gate has not been addressed yet.
  it('leaves gateFixState unset when the marker points at a different gate', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockImplementation((content: string) => {
      if (typeof content === 'string' && content.includes('gate:')) {
        return { gate: 'CONCERNS', story: '1.1', updated: '2026-06-02T10:00:00Z' };
      }
      return {
        prd: { prdFile: 'docs/prd.md', prdSharded: false },
        architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
        devStoryLocation: 'docs/stories',
        qa: { qaLocation: 'docs/qa' },
      };
    });
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      if (filePath.includes('prd.md')) return '## Epic 1: Foundation\n';
      if (filePath.endsWith('1.1-foo.yml')) return "schema: 1\nstory: '1.1'\ngate: CONCERNS\nupdated: '2026-06-02T10:00:00Z'\n";
      if (filePath.endsWith('1.1.story.md')) {
        return '# Story 1.1\n\n## Status\n\nReady for Review\n\n<!-- hammoc:qa-fix gate="2026-06-01T10:00:00Z" applied="true" -->\n';
      }
      throw makeEnoent();
    });
    mockStat.mockImplementation(async (p: string) => {
      if (p.endsWith('1.1-foo.yml')) return { mtimeMs: 1000 };
      if (p.endsWith('1.1.story.md')) return { mtimeMs: 1000 };
      throw makeEnoent();
    });
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === path.join(PROJECT_ROOT, 'docs/stories')) return ['1.1.story.md'];
      if (dir === path.join(PROJECT_ROOT, 'docs/qa', 'gates')) return ['1.1-foo.yml'];
      throw makeEnoent();
    });
    const result = await bmadStatusService.scanProject(PROJECT_ROOT);
    const epic1 = result.epics.find((e) => e.number === 1);
    expect(epic1!.stories[0].gateResult).toBe('CONCERNS');
    expect(epic1!.stories[0].gateFixState).toBeUndefined();
  });

  // TC-BS-13g: a gate file that fails to parse is collected into gateParseErrors
  // (and treated as "no gate", so its story keeps gateResult undefined). This is
  // the signal the BMad overview banner reads to warn the user.
  it('collects gateParseErrors when a gate file fails to parse', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockImplementation((content: string) => {
      if (typeof content === 'string' && content.includes('gate:')) {
        throw new Error('bad indentation of a mapping entry');
      }
      return {
        prd: { prdFile: 'docs/prd.md', prdSharded: false },
        architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
        devStoryLocation: 'docs/stories',
        qa: { qaLocation: 'docs/qa' },
      };
    });
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      if (filePath.includes('prd.md')) return '## Epic 1: Foundation\n';
      if (filePath.endsWith('1.1-foo.yml')) return "schema: 1\nstory: '1.1'\ngate: CONCERNS\n";
      throw makeEnoent();
    });
    mockStat.mockImplementation(async (p: string) => {
      if (p.endsWith('1.1-foo.yml')) return { mtimeMs: 1000 };
      if (p.endsWith('1.1.story.md')) return { mtimeMs: 1000 };
      throw makeEnoent();
    });
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === path.join(PROJECT_ROOT, 'docs/stories')) return ['1.1.story.md'];
      if (dir === path.join(PROJECT_ROOT, 'docs/qa', 'gates')) return ['1.1-foo.yml'];
      throw makeEnoent();
    });
    setupStoryContentMock('# Story 1.1\n\n## Status\n\nReady for Review\n');

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);
    expect(result.gateParseErrors).toBeDefined();
    expect(result.gateParseErrors).toHaveLength(1);
    expect(result.gateParseErrors![0].storyId).toBe('1.1');
    expect(result.gateParseErrors![0].file).toBe('1.1-foo.yml');
    // An unparseable gate is treated as "no gate".
    const epic1 = result.epics.find((e) => e.number === 1);
    expect(epic1!.stories[0].gateResult).toBeUndefined();
  });

  // TC-BS-14: 스토리 파일이 없는 에픽도 빈 stories 배열로 반환한다
  it('returns epics with empty stories when no story files exist', async () => {
    (yaml.load as ReturnType<typeof vi.fn>).mockReturnValue({
      prd: { prdFile: 'docs/prd.md', prdSharded: false },
      architecture: { architectureFile: 'docs/architecture.md', architectureSharded: false },
      devStoryLocation: 'docs/stories',
    });
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes('core-config.yaml')) return VALID_CONFIG_YAML;
      if (filePath.includes('prd.md'))
        return '## Epic 5: Future Feature\n## Epic 6: Another Feature\n';
      throw makeEnoent();
    });
    mockStat.mockRejectedValue(makeEnoent());
    mockReaddir.mockImplementation(async (dir: string) => {
      if (dir === path.join(PROJECT_ROOT, 'docs/stories')) return [];
      throw makeEnoent();
    });

    const result = await bmadStatusService.scanProject(PROJECT_ROOT);

    expect(result.epics[0].stories).toEqual([]);
    expect(result.epics[1].stories).toEqual([]);
  });
});

// Story 43.2: MethodologyStatusProvider conformance + self-registration seam.
describe('bmadStatusService as a MethodologyStatusProvider (Story 43.2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // TC-BS-43.2a: declares its methodology discriminator.
  it('declares methodology "bmad"', () => {
    expect(bmadStatusService.methodology).toBe('bmad');
  });

  // TC-BS-43.2b: self-registration seam. This is the ONLY test that verifies the
  // real module-load registration actually fired — the provider unit test uses
  // fakes and the controller test mocks the dispatch, so neither exercises it.
  // Without this assertion, a missing registerMethodologyStatusProvider() call
  // would let the whole suite pass green while the seam silently dies.
  it('self-registers into the methodology-status registry on module load', () => {
    expect(getMethodologyStatusProvider('bmad')).toBe(bmadStatusService);
  });

  // TC-BS-43.2c: scanProject delegates to getStatus in probe mode (no
  // `.bmad-core` → NOT_BMAD_PROJECT for the board / legacy route) while the
  // interface method owns the behavior (RU-04.1.verify.v2 #3).
  it('scanProject delegates to getStatus in probe mode', async () => {
    const spy = vi
      .spyOn(bmadStatusService, 'getStatus')
      .mockResolvedValue({
        config: {},
        documents: {
          prd: { exists: false, path: '' },
          architecture: { exists: false, path: '' },
          supplementary: [],
        },
        auxiliaryDocuments: [],
        epics: [],
      });

    await bmadStatusService.scanProject('/some/project');

    expect(spy).toHaveBeenCalledWith('/some/project', { requireMarker: true });
    spy.mockRestore();
  });
});
