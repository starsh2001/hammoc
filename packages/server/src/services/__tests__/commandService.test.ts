/**
 * Unit Tests for CommandService
 * [Source: Story 5.1 - Task 1]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import type { ProjectInfo } from '@hammoc/shared';

// Hoist mock to avoid initialization issues
const { mockScanProjects, mockLookupEngineCommands } = vi.hoisted(() => ({
  mockScanProjects: vi.fn(),
  mockLookupEngineCommands: vi.fn(),
}));

// Mock fs/promises
vi.mock('fs/promises');

// Mock os.homedir
vi.mock('os', () => ({
  default: { homedir: () => '/Users/test' },
  homedir: () => '/Users/test',
}));

// Mock projectService
vi.mock('../projectService', () => ({
  projectService: {
    scanProjects: mockScanProjects,
  },
}));

// Story BS-19: never start a real engine from a unit test. `null` is the
// lookup-failed answer, so an un-stubbed test asserts the DISK-ONLY palette —
// i.e. exactly today's output, which is what AC2 promises never gets worse.
vi.mock('../chatService', () => ({
  lookupEngineCommands: mockLookupEngineCommands,
}));

import { commandService } from '../commandService.js';

const mockFs = vi.mocked(fs);

const mockProject: ProjectInfo = {
  originalPath: '/Users/test/my-project',
  projectSlug: 'test-slug',
  sessionCount: 1,
  lastModified: '2026-01-30T10:00:00Z',
  isBmadProject: true,
};

const agentMdContent = `# Agent PM

Some description here.

\`\`\`yaml
agent:
  name: PM (Product Manager)
  id: pm
  title: Product Manager
  icon: "\uD83D\uDCCB"
\`\`\`

More content below.
`;

const agentMdNoYaml = `# Agent without YAML block

Just a markdown file with no yaml block.
`;

const agentMdInvalidYaml = `# Agent with invalid YAML

\`\`\`yaml
agent:
  name: [invalid
  id: broken
\`\`\`
`;

const coreConfigContent = `slashPrefix: BMad
markdownExploder: true
`;

const coreConfigCustomPrefix = `slashPrefix: Custom
markdownExploder: true
`;

describe('CommandService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockScanProjects.mockResolvedValue([mockProject]);
    mockLookupEngineCommands.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('getCommands', () => {
    it('should return BUILTIN_COMMANDS when project not found', async () => {
      mockScanProjects.mockResolvedValue([]);

      const result = await commandService.getCommands('nonexistent');
      expect(result).toHaveLength(1);
      expect(result[0].command).toBe('/compact');
    });

    it('should return BUILTIN_COMMANDS when .bmad-core directory does not exist', async () => {
      mockFs.stat.mockRejectedValue(new Error('ENOENT'));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.readdir.mockResolvedValue([] as any);

      const result = await commandService.getCommands('test-slug');
      expect(result).toHaveLength(1);
      expect(result[0].command).toBe('/compact');
    });

    it('should scan agents and tasks from .bmad-core directory', async () => {
      // .bmad-core stat
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);
      // core-config.yaml
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = String(filePath);
        if (p.endsWith('core-config.yaml')) return coreConfigContent;
        if (p.endsWith('pm.md')) return agentMdContent;
        return '';
      });
      // agents readdir
      mockFs.readdir.mockImplementation(async (dirPath: unknown) => {
        const p = String(dirPath);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('agents')) return ['pm.md'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('tasks')) return ['create-doc.md'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return [] as any;
      });

      const result = await commandService.getCommands('test-slug');

      expect(result).toHaveLength(3);
      expect(result[0]).toEqual({
        command: '/compact',
        name: 'compact',
        description: 'Compact conversation context',
        category: 'builtin',
        // BS-19 AC3 branch ①: Hammoc's own UI owns compaction. Flagged, not
        // removed — the entry has to stay so the favorites chip resolves.
        hiddenFromPalette: true,
      });
      expect(result[1]).toEqual({
        command: '/BMad:agents:pm',
        name: 'PM',
        description: 'Product Manager',
        category: 'agent',
        icon: '\uD83D\uDCCB',
      });
      expect(result[2]).toEqual({
        command: '/BMad:tasks:create-doc',
        name: 'create-doc',
        description: 'create-doc task',
        category: 'task',
      });
    });

    it('should use custom slashPrefix from core-config.yaml', async () => {
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = String(filePath);
        if (p.endsWith('core-config.yaml')) return coreConfigCustomPrefix;
        if (p.endsWith('pm.md')) return agentMdContent;
        return '';
      });
      mockFs.readdir.mockImplementation(async (dirPath: unknown) => {
        const p = String(dirPath);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('agents')) return ['pm.md'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('tasks')) return [] as any;
        return [];
      });

      const result = await commandService.getCommands('test-slug');

      expect(result[1].command).toBe('/Custom:agents:pm');
    });

    it('should default to "BMad" when core-config.yaml is missing', async () => {
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = String(filePath);
        if (p.endsWith('core-config.yaml')) throw new Error('ENOENT');
        if (p.endsWith('pm.md')) return agentMdContent;
        return '';
      });
      mockFs.readdir.mockImplementation(async (dirPath: unknown) => {
        const p = String(dirPath);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('agents')) return ['pm.md'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('tasks')) return [] as any;
        return [];
      });

      const result = await commandService.getCommands('test-slug');

      expect(result[1].command).toBe('/BMad:agents:pm');
    });

    it('should skip agent files without yaml block', async () => {
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = String(filePath);
        if (p.endsWith('core-config.yaml')) return coreConfigContent;
        if (p.endsWith('no-yaml.md')) return agentMdNoYaml;
        return '';
      });
      mockFs.readdir.mockImplementation(async (dirPath: unknown) => {
        const p = String(dirPath);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('agents')) return ['no-yaml.md'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('tasks')) return [] as any;
        return [];
      });

      const result = await commandService.getCommands('test-slug');

      // Only BUILTIN_COMMANDS, no agents parsed
      expect(result).toHaveLength(1);
      expect(result[0].command).toBe('/compact');
    });

    it('should skip agent files with invalid yaml', async () => {
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = String(filePath);
        if (p.endsWith('core-config.yaml')) return coreConfigContent;
        if (p.endsWith('invalid.md')) return agentMdInvalidYaml;
        return '';
      });
      mockFs.readdir.mockImplementation(async (dirPath: unknown) => {
        const p = String(dirPath);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('agents')) return ['invalid.md'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('tasks')) return [] as any;
        return [];
      });

      const result = await commandService.getCommands('test-slug');

      // Should skip the invalid file but not crash, only BUILTIN_COMMANDS
      expect(result).toHaveLength(1);
      expect(result[0].command).toBe('/compact');
    });

    it('should return empty when agents and tasks directories do not exist', async () => {
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = String(filePath);
        if (p.endsWith('core-config.yaml')) return coreConfigContent;
        return '';
      });
      mockFs.readdir.mockRejectedValue(new Error('ENOENT'));

      const result = await commandService.getCommands('test-slug');

      expect(result).toHaveLength(1);
      expect(result[0].command).toBe('/compact');
    });

    it('should skip non-.md files in agents and tasks', async () => {
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = String(filePath);
        if (p.endsWith('core-config.yaml')) return coreConfigContent;
        return '';
      });
      mockFs.readdir.mockImplementation(async (dirPath: unknown) => {
        const p = String(dirPath);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('agents')) return ['readme.txt', '.DS_Store'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('tasks')) return ['config.yaml'] as any;
        return [];
      });

      const result = await commandService.getCommands('test-slug');

      expect(result).toHaveLength(1);
      expect(result[0].command).toBe('/compact');
    });
  });

  describe('parseStarCommands', () => {
    it('TC1: should extract StarCommand[] from agent with commands section', () => {
      const agentYaml = {
        agent: { id: 'sm', name: 'Bob', title: 'Scrum Master' },
        commands: [
          { help: 'Show numbered list of the following commands to allow selection' },
          { draft: 'Execute task create-next-story.md' },
          { exit: 'Say goodbye as the Scrum Master' },
        ] as Record<string, string>[],
      };

      const result = commandService.parseStarCommands('sm', agentYaml);

      expect(result).toHaveLength(3);
      expect(result[0]).toEqual({
        agentId: 'sm',
        command: 'help',
        description: 'Show numbered list of the following commands to allow selection',
      });
      expect(result[1]).toEqual({
        agentId: 'sm',
        command: 'draft',
        description: 'Execute task create-next-story.md',
      });
      expect(result[2]).toEqual({
        agentId: 'sm',
        command: 'exit',
        description: 'Say goodbye as the Scrum Master',
      });
    });

    it('TC2: should return empty array when commands section is missing', () => {
      const agentYaml = {
        agent: { id: 'analyst', name: 'Alice', title: 'Business Analyst' },
      };

      const result = commandService.parseStarCommands('analyst', agentYaml);
      expect(result).toEqual([]);
    });

    it('TC3: should return empty array when commands array is empty', () => {
      const agentYaml = {
        agent: { id: 'dev', name: 'James', title: 'Developer' },
        commands: [],
      };

      const result = commandService.parseStarCommands('dev', agentYaml);
      expect(result).toEqual([]);
    });

    it('TC11: should handle plain object commands format (bmad-orchestrator style)', () => {
      const agentYaml = {
        agent: { id: 'bmad-orchestrator', name: 'BMad Orchestrator', title: 'Master Orchestrator' },
        commands: {
          help: 'Show this guide with available agents and workflows',
          agent: 'Transform into a specialized agent',
          exit: 'Return to BMad or exit session',
        } as unknown as Record<string, string>[],
      };

      const result = commandService.parseStarCommands('bmad-orchestrator', agentYaml);

      expect(result).toHaveLength(3);
      expect(result[0]).toEqual({
        agentId: 'bmad-orchestrator',
        command: 'help',
        description: 'Show this guide with available agents and workflows',
      });
      expect(result[1]).toEqual({
        agentId: 'bmad-orchestrator',
        command: 'agent',
        description: 'Transform into a specialized agent',
      });
      expect(result[2]).toEqual({
        agentId: 'bmad-orchestrator',
        command: 'exit',
        description: 'Return to BMad or exit session',
      });
    });

    it('TC12: should include commands with non-string description values using empty description', () => {
      const agentYaml = {
        agent: { id: 'dev', name: 'James', title: 'Developer' },
        commands: [
          { help: 'Show numbered list of commands' },
          { 'develop-story': [{ 'order-of-execution': 'Read task...' }, { blocking: 'HALT for...' }] },
          { exit: 'Say goodbye as the Developer' },
        ] as Record<string, string>[],
      };

      const result = commandService.parseStarCommands('dev', agentYaml);

      expect(result).toHaveLength(3);
      expect(result[0].command).toBe('help');
      expect(result[1]).toEqual({ agentId: 'dev', command: 'develop-story', description: 'Complex workflow command' });
      expect(result[2].command).toBe('exit');
    });
  });

  describe('scanStarCommands', () => {
    const agentMdWithCommands = `# Agent SM
\`\`\`yaml
agent:
  name: Bob
  id: sm
  title: Scrum Master
  icon: "🏃"
commands:
  - help: Show numbered list of the following commands to allow selection
  - draft: Execute task create-next-story.md
  - exit: Say goodbye as the Scrum Master
\`\`\`
`;

    const agentMdNoCommands = `# Agent Analyst
\`\`\`yaml
agent:
  name: Alice
  id: analyst
  title: Business Analyst
  icon: "🔍"
\`\`\`
`;

    it('TC4: should group star commands by agent, excluding agents without commands', async () => {
      mockFs.readdir.mockImplementation(async (dirPath: unknown) => {
        const p = String(dirPath);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('agents')) return ['sm.md', 'analyst.md'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return [] as any;
      });
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = String(filePath);
        if (p.endsWith('sm.md')) return agentMdWithCommands;
        if (p.endsWith('analyst.md')) return agentMdNoCommands;
        return '';
      });

      const result = await commandService.scanStarCommands('/fake/.bmad-core');

      expect(Object.keys(result)).toEqual(['sm']);
      expect(result['sm']).toHaveLength(3);
      expect(result['sm'][0].command).toBe('help');
      expect(result['analyst']).toBeUndefined();
    });

    it('TC5: should return empty object when agents directory does not exist', async () => {
      mockFs.readdir.mockRejectedValue(new Error('ENOENT'));

      const result = await commandService.scanStarCommands('/fake/.bmad-core');
      expect(result).toEqual({});
    });

    it('TC13: should handle agent with plain object commands format (orchestrator style)', async () => {
      const agentMdObjectCommands = `# BMad Orchestrator
\`\`\`yaml
agent:
  name: BMad Orchestrator
  id: bmad-orchestrator
  title: Master Orchestrator
  icon: "🎭"
commands:
  help: Show this guide
  agent: Transform into a specialized agent
  exit: Return to BMad or exit session
\`\`\`
`;
      mockFs.readdir.mockImplementation(async (dirPath: unknown) => {
        const p = String(dirPath);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('agents')) return ['orchestrator.md'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return [] as any;
      });
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = String(filePath);
        if (p.endsWith('orchestrator.md')) return agentMdObjectCommands;
        return '';
      });

      const result = await commandService.scanStarCommands('/fake/.bmad-core');

      expect(Object.keys(result)).toEqual(['bmad-orchestrator']);
      expect(result['bmad-orchestrator']).toHaveLength(3);
      expect(result['bmad-orchestrator'][0].command).toBe('help');
      expect(result['bmad-orchestrator'][2].command).toBe('exit');
    });

    it('TC6: should skip agents with YAML parse failure (graceful degradation)', async () => {
      mockFs.readdir.mockImplementation(async (dirPath: unknown) => {
        const p = String(dirPath);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('agents')) return ['good.md', 'bad.md'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return [] as any;
      });
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = String(filePath);
        if (p.endsWith('good.md')) return agentMdWithCommands;
        if (p.endsWith('bad.md')) return agentMdInvalidYaml;
        return '';
      });

      const result = await commandService.scanStarCommands('/fake/.bmad-core');

      expect(Object.keys(result)).toEqual(['sm']);
      expect(result['sm']).toHaveLength(3);
    });
  });

  describe('getCommandsWithStarCommands', () => {
    const agentMdWithCommands = `# Agent SM
\`\`\`yaml
agent:
  name: Bob
  id: sm
  title: Scrum Master
  icon: "🏃"
commands:
  - help: Show numbered list of commands
  - exit: Say goodbye
\`\`\`
`;

    it('TC7: should return commands + starCommands in response', async () => {
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = String(filePath);
        if (p.endsWith('core-config.yaml')) return coreConfigContent;
        if (p.endsWith('sm.md')) return agentMdWithCommands;
        return '';
      });
      mockFs.readdir.mockImplementation(async (dirPath: unknown) => {
        const p = String(dirPath);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('agents')) return ['sm.md'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('tasks')) return [] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return [] as any;
      });

      const result = await commandService.getCommandsWithStarCommands('test-slug');

      expect(result.commands).toBeDefined();
      expect(result.commands.length).toBeGreaterThanOrEqual(1);
      expect(result.starCommands).toBeDefined();
      expect(result.starCommands['sm']).toHaveLength(2);
      expect(result.starCommands['sm'][0]).toEqual({
        agentId: 'sm',
        command: 'help',
        description: 'Show numbered list of commands',
      });
    });

    it('TC8: should return BUILTIN_COMMANDS + empty starCommands when project not found', async () => {
      mockScanProjects.mockResolvedValue([]);

      const result = await commandService.getCommandsWithStarCommands('nonexistent');

      expect(result.commands).toHaveLength(1);
      expect(result.commands[0].command).toBe('/compact');
      expect(result.starCommands).toEqual({});
    });

    it('TC9: getCommands still works after refactoring', async () => {
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = String(filePath);
        if (p.endsWith('core-config.yaml')) return coreConfigContent;
        if (p.endsWith('pm.md')) return agentMdContent;
        return '';
      });
      mockFs.readdir.mockImplementation(async (dirPath: unknown) => {
        const p = String(dirPath);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('agents')) return ['pm.md'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.includes('tasks')) return ['create-doc.md'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return [] as any;
      });

      const result = await commandService.getCommands('test-slug');

      expect(result).toHaveLength(3);
      expect(result[0].command).toBe('/compact');
      expect(result[1].command).toBe('/BMad:agents:pm');
      expect(result[2].command).toBe('/BMad:tasks:create-doc');
    });
  });

  describe('parseAgentYaml', () => {
    it('should extract agent data from yaml block in markdown', () => {
      const result = commandService.parseAgentYaml(agentMdContent);

      expect(result?.agent?.id).toBe('pm');
      expect(result?.agent?.name).toBe('PM (Product Manager)');
      expect(result?.agent?.icon).toBe('\uD83D\uDCCB');
      expect(result?.agent?.title).toBe('Product Manager');
    });

    it('should return null when no yaml block found', () => {
      const result = commandService.parseAgentYaml(agentMdNoYaml);
      expect(result).toBeNull();
    });

    it('should return null for invalid yaml', () => {
      const result = commandService.parseAgentYaml(agentMdInvalidYaml);
      expect(result).toBeNull();
    });
  });

  describe('scanClaudeSkills (BS-1)', () => {
    const skillMdContent = `---
name: my-skill
description: A test skill
---
# My Skill
`;

    const globalSkillMdContent = `---
name: global-helper
description: A global helper skill
---
# Global Helper
`;

    it('should return project skills with scope "project"', async () => {
      const norm = (p: string) => p.replace(/\\/g, '/');
      mockFs.readdir.mockImplementation(async (dirPath: unknown) => {
        const p = norm(String(dirPath));
        if (p.includes('.claude/skills') && !p.includes('/Users/test')) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return ['my-skill'] as any;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return [] as any;
      });
      mockFs.stat.mockImplementation(async (filePath: unknown) => {
        const p = norm(String(filePath));
        if (p.endsWith('my-skill') || p.endsWith('global-helper')) {
          return { isDirectory: () => true } as import('fs').Stats;
        }
        return { isDirectory: () => false } as import('fs').Stats;
      });
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = norm(String(filePath));
        if (p.includes('my-skill') && p.endsWith('SKILL.md')) return skillMdContent;
        return '';
      });

      const result = await commandService.scanClaudeSkills('/fake/project');

      const projectSkills = result.filter((s) => s.scope === 'project');
      expect(projectSkills).toHaveLength(1);
      expect(projectSkills[0].command).toBe('/my-skill');
      expect(projectSkills[0].scope).toBe('project');
    });

    it('should return global skills with scope "global"', async () => {
      // Normalize paths for cross-platform (Windows uses backslashes)
      const norm = (p: string) => p.replace(/\\/g, '/');
      mockFs.readdir.mockImplementation(async (dirPath: unknown) => {
        const p = norm(String(dirPath));
        if (p.includes('/Users/test') && p.endsWith('.claude/skills')) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return ['global-helper'] as any;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return [] as any;
      });
      mockFs.stat.mockImplementation(async (filePath: unknown) => {
        const p = norm(String(filePath));
        if (p.endsWith('global-helper')) {
          return { isDirectory: () => true } as import('fs').Stats;
        }
        return { isDirectory: () => false } as import('fs').Stats;
      });
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = norm(String(filePath));
        if (p.includes('global-helper') && p.endsWith('SKILL.md')) return globalSkillMdContent;
        return '';
      });

      const result = await commandService.scanClaudeSkills('/fake/project');

      const globalSkills = result.filter((s) => s.scope === 'global');
      expect(globalSkills).toHaveLength(1);
      expect(globalSkills[0].command).toBe('/global-helper');
      expect(globalSkills[0].scope).toBe('global');
    });

    it('should return empty array when ~/.claude/skills/ does not exist (no error)', async () => {
      mockFs.readdir.mockRejectedValue(new Error('ENOENT'));

      const result = await commandService.scanClaudeSkills('/fake/project');

      expect(result).toEqual([]);
    });

    it('should include same-name skills from both directories (no dedup)', async () => {
      mockFs.readdir.mockImplementation(async (dirPath: unknown) => {
        const p = String(dirPath);
        if (p.includes('/Users/test/.claude/skills')) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return ['shared-skill'] as any;
        }
        if (p.includes('.claude') && p.includes('skills')) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return ['shared-skill'] as any;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return [] as any;
      });
      mockFs.stat.mockImplementation(async () => {
        return { isDirectory: () => true } as import('fs').Stats;
      });

      const sharedSkillMd = `---
name: shared-skill
description: A shared skill
---
`;
      mockFs.readFile.mockImplementation(async () => sharedSkillMd);

      const result = await commandService.scanClaudeSkills('/fake/project');

      // Both should be present — project and global
      expect(result).toHaveLength(2);
      const scopes = result.map((s) => s.scope);
      expect(scopes).toContain('project');
      expect(scopes).toContain('global');
    });
  });

  describe('scanClaudeCommands (Story 28.5)', () => {
    function setupCommandsReaddir(
      tree: Record<string, Array<{ name: string; isFile: boolean }>>,
    ): void {
      mockFs.readdir.mockImplementation(async (dirPath: unknown, opts?: unknown) => {
        const p = String(dirPath).replace(/\\/g, '/');
        const entries = tree[p] ?? [];
        // Caller passes { withFileTypes: true } in scanClaudeCommands.
        const optsObj = opts as { withFileTypes?: boolean } | undefined;
        if (optsObj?.withFileTypes) {
          return entries.map((e) => ({
            name: e.name,
            isFile: () => e.isFile,
            isDirectory: () => !e.isFile,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- readdir is overloaded; this one mock answers both its Dirent and its string form
          })) as any;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return entries.map((e) => e.name) as any;
      });
    }

    it('flat .claude/commands/foo.md → /foo with category=command', async () => {
      mockFs.stat.mockImplementation(async (p: unknown) => {
        const s = String(p);
        if (s.endsWith('.claude/commands') || s.endsWith('.claude\\commands')) {
          return { isDirectory: () => true } as import('fs').Stats;
        }
        return { isDirectory: () => false } as import('fs').Stats;
      });
      setupCommandsReaddir({
        '/fake/project/.claude/commands': [{ name: 'foo.md', isFile: true }],
        '/Users/test/.claude/commands': [],
      });
      mockFs.readFile.mockResolvedValue('---\ndescription: hi\n---\n\nbody\n');

      const result = await commandService.scanClaudeCommands('/fake/project');
      const command = result.find((c) => c.command === '/foo');
      expect(command).toBeDefined();
      expect(command!.category).toBe('command');
      expect(command!.scope).toBe('project');
    });

    it('nested .claude/commands/sub/foo.md → /sub:foo (colon converted)', async () => {
      mockFs.stat.mockImplementation(async (p: unknown) => {
        const s = String(p);
        if (s.endsWith('.claude/commands') || s.endsWith('.claude\\commands')) {
          return { isDirectory: () => true } as import('fs').Stats;
        }
        return { isDirectory: () => false } as import('fs').Stats;
      });
      setupCommandsReaddir({
        '/fake/project/.claude/commands': [{ name: 'sub', isFile: false }],
        '/fake/project/.claude/commands/sub': [{ name: 'foo.md', isFile: true }],
        '/Users/test/.claude/commands': [],
      });
      mockFs.readFile.mockResolvedValue('# body\n');

      const result = await commandService.scanClaudeCommands('/fake/project');
      const command = result.find((c) => c.command === '/sub:foo');
      expect(command).toBeDefined();
      expect(command!.category).toBe('command');
    });

    it('getCommandsWithStarCommands de-dups BMad mirror against scanned commands', async () => {
      mockScanProjects.mockResolvedValue([mockProject]);
      mockFs.stat.mockImplementation(async (p: unknown) => {
        const s = String(p).replace(/\\/g, '/');
        if (s.endsWith('.bmad-core') || s.endsWith('.claude/commands')) {
          return { isDirectory: () => true } as import('fs').Stats;
        }
        return { isDirectory: () => false } as import('fs').Stats;
      });
      mockFs.readFile.mockImplementation(async (p: unknown) => {
        const s = String(p).replace(/\\/g, '/');
        if (s.endsWith('core-config.yaml')) return 'slashPrefix: BMad\n';
        if (s.endsWith('agents/sm.md') && s.includes('.bmad-core')) return agentMdWithCommands;
        if (s.endsWith('BMad/agents/sm.md')) return '# /sm Command\n\n<!-- Powered by BMAD™ Core -->\n';
        return '';
      });
      setupCommandsReaddir({
        '/Users/test/my-project/.bmad-core/agents': [],
        '/Users/test/my-project/.bmad-core/tasks': [],
        '/Users/test/my-project/.claude/commands': [{ name: 'BMad', isFile: false }],
        '/Users/test/my-project/.claude/commands/BMad': [{ name: 'agents', isFile: false }],
        '/Users/test/my-project/.claude/commands/BMad/agents': [{ name: 'sm.md', isFile: true }],
        '/Users/test/my-project/.claude/skills': [],
        '/Users/test/.claude/skills': [],
        '/Users/test/.claude/commands': [],
      });
      // The BMad sm agent that scanAgents() will return.
      mockFs.readdir.mockImplementation(async (dirPath: unknown, opts?: unknown) => {
        const s = String(dirPath).replace(/\\/g, '/');
        if (opts && (opts as { withFileTypes?: boolean }).withFileTypes) {
          if (s === '/Users/test/my-project/.claude/commands') {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            return [{ name: 'BMad', isFile: () => false, isDirectory: () => true }] as any;
          }
          if (s === '/Users/test/my-project/.claude/commands/BMad') {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            return [{ name: 'agents', isFile: () => false, isDirectory: () => true }] as any;
          }
          if (s === '/Users/test/my-project/.claude/commands/BMad/agents') {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            return [{ name: 'sm.md', isFile: () => true, isDirectory: () => false }] as any;
          }
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return [] as any;
        }
        // Fallback for skills + bmad scans (not withFileTypes)
        if (s.endsWith('.bmad-core/agents')) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return ['sm.md'] as any;
        }
        if (s.endsWith('.bmad-core/tasks')) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return [] as any;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return [] as any;
      });

      const result = await commandService.getCommandsWithStarCommands('test-slug');
      const matching = result.commands.filter((c) => c.command === '/BMad:agents:sm');
      // After de-dup, only one /BMad:agents:sm entry should remain (the BMad agent
      // metadata wins over the .claude/commands/BMad/agents/sm.md mirror).
      expect(matching).toHaveLength(1);
      expect(matching[0].category).toBe('agent');
    });

    it('returns empty array when no .claude/commands/ exists at any scope', async () => {
      mockFs.stat.mockResolvedValue({ isDirectory: () => false } as import('fs').Stats);
      setupCommandsReaddir({});
      const result = await commandService.scanClaudeCommands('/fake/project');
      expect(result).toEqual([]);
    });

    it('getCommands scans .claude/commands for a NON-BMad project (regression: was gated behind BMad)', async () => {
      // Project without a .bmad-core directory — previously the command scan was
      // skipped entirely, dropping user-global and project commands.
      mockScanProjects.mockResolvedValue([{ ...mockProject, isBmadProject: false }]);
      mockFs.stat.mockImplementation(async (p: unknown) => {
        const s = String(p).replace(/\\/g, '/');
        if (s.endsWith('.bmad-core')) throw new Error('ENOENT');
        if (s.endsWith('.claude/commands')) return { isDirectory: () => true } as import('fs').Stats;
        return { isDirectory: () => false } as import('fs').Stats;
      });
      setupCommandsReaddir({
        '/Users/test/my-project/.claude/commands': [{ name: 'foo.md', isFile: true }],
        '/Users/test/.claude/commands': [{ name: 'global-cmd.md', isFile: true }],
      });
      mockFs.readFile.mockResolvedValue('---\ndescription: hi\n---\n\nbody\n');

      const result = await commandService.getCommands('test-slug');
      const cmds = result.map((c) => c.command);
      expect(cmds).toContain('/foo'); // project-scoped command
      expect(cmds).toContain('/global-cmd'); // user-global command
    });

    const agentMdWithCommands = `# Agent SM
\`\`\`yaml
agent:
  name: Bob
  id: sm
  title: Scrum Master
  icon: "🏃"
\`\`\`
`;
  });

  /**
   * Story BS-19 — the palette's roster is the ENGINE's answer, decorated with the
   * disk scan's display metadata.
   *
   * Every guard below goes through `getCommandsWithStarCommands`, not `getCommands`:
   * the REST endpoint only calls the former, and the latter has no production caller
   * at all. Hanging the guards on `getCommands` (which every older test in this file
   * does) would let a split implementation go fully green while the palette does not
   * change by one entry.
   */
  describe('BS-19: engine roster composition', () => {
    /** Roster entries as the engine really shapes them: NO leading slash. */
    const rosterEntry = (name: string, extra: Partial<{ description: string; argumentHint: string; aliases: string[] }> = {}) => ({
      name,
      description: extra.description ?? `${name} from the engine`,
      argumentHint: extra.argumentHint ?? '',
      ...(extra.aliases ? { aliases: extra.aliases } : {}),
    });

    /** A BMad project with one agent, one task, and one global skill on disk. */
    function setupDisk() {
      mockFs.stat.mockImplementation(async (p: unknown) => {
        const s = String(p).replace(/\\/g, '/');
        if (s.endsWith('.bmad-core')) return { isDirectory: () => true } as import('fs').Stats;
        if (s.includes('/.claude/skills/')) return { isDirectory: () => true } as import('fs').Stats;
        return { isDirectory: () => false } as import('fs').Stats;
      });
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = String(filePath).replace(/\\/g, '/');
        if (p.endsWith('core-config.yaml')) return coreConfigContent;
        if (p.endsWith('pm.md')) return agentMdContent;
        if (p.includes('/skills/frontend-design/')) return '---\nname: frontend-design\ndescription: disk description for frontend-design\n---\n';
        if (p.includes('/skills/legacy-skill/')) return '---\nname: legacy-skill\ndescription: a skill the user switched off\n---\n';
        return '';
      });
      mockFs.readdir.mockImplementation(async (dirPath: unknown, opts?: unknown) => {
        const p = String(dirPath).replace(/\\/g, '/');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (opts) return [] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.endsWith('.bmad-core/agents')) return ['pm.md'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p.endsWith('.bmad-core/tasks')) return ['create-doc.md'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (p === '/Users/test/.claude/skills') return ['frontend-design', 'legacy-skill'] as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return [] as any;
      });
    }

    it('lets the disk supply category, icon, scope and display name to roster entries', async () => {
      setupDisk();
      mockLookupEngineCommands.mockResolvedValue([
        rosterEntry('compact'),
        rosterEntry('BMad:agents:pm'),
        rosterEntry('BMad:tasks:create-doc'),
        rosterEntry('frontend-design:frontend-design', { description: '(frontend-design) engine description' }),
        rosterEntry('security-review', { argumentHint: '[scope]' }),
        rosterEntry('usage', { aliases: ['cost', 'stats'] }),
        // Hammoc's own bundled plugin skills (AC5): colon-shaped and with no disk
        // twin, which is the ONLY shape that reaches the roster-only defaults with a
        // prefix on it. Every other roster-only entry here is bare, and the one other
        // colon-shaped entry has a disk twin — so without this fixture the prefix
        // survival and the `scope='plugin'` default are both unasserted.
        rosterEntry('hammoc:board-standup'),
        // `legacy-skill` is on disk but ABSENT from the roster: the user switched it
        // off, so its file survives while the engine will not run it.
      ]);

      const { commands } = await commandService.getCommandsWithStarCommands('test-slug');
      const byCommand = new Map(commands.map((c) => [c.command, c]));

      // Roster entry ⨯ disk match → the disk's display metadata is inherited.
      expect(byCommand.get('/BMad:agents:pm')).toMatchObject({
        category: 'agent',
        icon: '📋',
        name: 'PM',
      });
      // …and the roster-only DEFAULTS must not leak into a merged entry. A BMad
      // command is colon-shaped without being a plugin, so a default applied on
      // "scope happens to be empty" rather than "there is no disk twin" would move
      // every BMad favorite out of the project colour group.
      expect(byCommand.get('/BMad:agents:pm')?.scope).toBeUndefined();
      // Roster-only entry → the documented defaults.
      expect(byCommand.get('/security-review')).toMatchObject({
        category: 'builtin',
        name: 'security-review',
        argumentHint: '[scope]',
      });
      expect(byCommand.get('/usage')?.aliases).toEqual(['cost', 'stats']);
      // AC5: the prefix is part of the name the engine answers to — stripping it to
      // make the row read nicer would type a command that does not exist.
      expect(byCommand.get('/hammoc:board-standup')).toMatchObject({
        category: 'builtin',
        scope: 'plugin',
      });
      // A skill the user turned off must not come back from disk.
      expect(byCommand.has('/legacy-skill')).toBe(false);
      // EVERY entry carries a leading slash — this is the string the composer types,
      // and the engine hands its names over without one.
      for (const cmd of commands) expect(cmd.command.startsWith('/')).toBe(true);
    });

    it('collapses the plugin-prefixed duplicate onto the disk name', async () => {
      setupDisk();
      mockLookupEngineCommands.mockResolvedValue([
        rosterEntry('frontend-design'),
        rosterEntry('frontend-design:frontend-design', { description: '(frontend-design) engine description' }),
      ]);

      const { commands } = await commandService.getCommandsWithStarCommands('test-slug');
      const matches = commands.filter((c) => c.command.includes('frontend-design'));

      expect(matches).toHaveLength(1);
      // Canonical = the DISK spelling: favorites are stored as this exact string, so
      // choosing the prefixed form would silently drop the user's chip.
      expect(matches[0].command).toBe('/frontend-design');
      expect(matches[0].command.startsWith('/')).toBe(true);
      expect(matches[0].scope).toBe('global');
      // Engine descriptions of plugin commands carry an "(plugin) " prefix in the
      // text, which reads wrong under the unprefixed name.
      expect(matches[0].description).toBe('disk description for frontend-design');
    });

    it('flags hidden commands instead of removing them', async () => {
      setupDisk();
      mockLookupEngineCommands.mockResolvedValue([
        rosterEntry('compact'),
        rosterEntry('model'),
        rosterEntry('fast', { argumentHint: '[on|off]' }),
        rosterEntry('security-review'),
        rosterEntry('debug', { argumentHint: '[issue description]' }),
        rosterEntry('loop'),
      ]);

      const { commands } = await commandService.getCommandsWithStarCommands('test-slug');
      const flag = (c: string) => commands.find((x) => x.command === c)?.hiddenFromPalette;

      // Branch ①: Hammoc's own UI owns these. Still in the LIST, because the
      // favorites chip for /compact is resolved by looking this list up by name.
      expect(flag('/compact')).toBe(true);
      expect(flag('/model')).toBe(true);
      // Scheduling belongs to Hammoc; the engine scheduler /loop needs is withheld.
      expect(flag('/loop')).toBe(true);
      // Branch ②: measured direct dispatch that answers "not available in the Agent SDK".
      expect(flag('/fast')).toBe(true);
      // Not hidden: the engine's own debug logging is a different control path from
      // Hammoc's logging settings, so branch ① does not apply.
      expect(flag('/debug')).toBeUndefined();
      expect(flag('/security-review')).toBeUndefined();
    });

    it('keeps star commands and the missing-directory warning on the roster path', async () => {
      setupDisk();
      mockFs.readFile.mockImplementation(async (filePath: unknown) => {
        const p = String(filePath).replace(/\\/g, '/');
        if (p.endsWith('core-config.yaml')) return coreConfigContent;
        if (p.endsWith('pm.md')) return `# Agent PM
\`\`\`yaml
agent:
  id: pm
  title: Product Manager
  icon: "📋"
commands:
  - help: Show numbered list of commands
\`\`\`
`;
        return '';
      });
      mockLookupEngineCommands.mockResolvedValue([rosterEntry('BMad:agents:pm')]);

      const result = await commandService.getCommandsWithStarCommands('test-slug');

      // Neither field has anything to do with the roster, and every other guard in
      // this story looks only at the command array — so folding the response
      // assembly into the composition helper would drop the BMad `*` menu and the
      // warning toast with nothing turning red.
      expect(result.starCommands['pm']).toHaveLength(1);
      expect(result.warnings).toEqual(['MISSING_CLAUDE_COMMANDS']);
    });

    it('narrows the palette to what the engine can run when the BMad mirror is missing', async () => {
      setupDisk();
      // BMad agents/tasks are synthesized from `.bmad-core`, but the engine only
      // enumerates the mirror under `.claude/commands/<prefix>/…` — the very
      // directory whose absence raises MISSING_CLAUDE_COMMANDS. So in this project
      // shape the lookup SUCCEEDS and simply has no BMad names in it.
      mockLookupEngineCommands.mockResolvedValue([
        rosterEntry('compact'),
        rosterEntry('frontend-design'),
      ]);

      const result = await commandService.getCommandsWithStarCommands('test-slug');

      // Roster authority applies here as everywhere: the entries drop out, and with
      // them any favorites chip pointing at one. That is intended — without the
      // mirror those names were never runnable as engine commands — but it is worth
      // pinning, because the AGENTS/TASKS grouping this story protects is invisible
      // in exactly this shape and the next reader would otherwise call it a bug.
      expect(result.commands.map((c) => c.command)).toEqual(['/compact', '/frontend-design']);
      // …and the warning that detects the missing mirror is raised in the same
      // response, so the narrowing always arrives with the reason for it attached.
      expect(result.warnings).toEqual(['MISSING_CLAUDE_COMMANDS']);
    });

    it('falls back to the disk list when the lookup is rejected', async () => {
      setupDisk();
      mockLookupEngineCommands.mockResolvedValue(null);

      const { commands } = await commandService.getCommandsWithStarCommands('test-slug');

      // Pinned to TODAY's output, not to whatever the new code produces: deriving
      // the expectation from the new implementation would let the built-in seed be
      // deleted, and that only shows up on this very path.
      expect(commands.map((c) => c.command)).toEqual([
        '/compact',
        '/BMad:agents:pm',
        '/BMad:tasks:create-doc',
        '/frontend-design',
        '/legacy-skill',
      ]);
      expect(commands.find((c) => c.command === '/BMad:agents:pm')).toMatchObject({
        category: 'agent',
        icon: '📋',
      });
      expect(commands.find((c) => c.command === '/frontend-design')?.scope).toBe('global');
      // The seed's single element backs a live favorites chip.
      expect(commands.some((c) => c.command === '/compact')).toBe(true);
    });

    it('falls back the same way when the lookup succeeds with an empty roster', async () => {
      setupDisk();
      // The lookup layer folds this into failure; assert the palette end-to-end too,
      // because a rejection-only stub leaves this path untested and the symptom
      // (an entirely empty palette) only appears here.
      mockLookupEngineCommands.mockResolvedValue(null);
      const rejected = await commandService.getCommandsWithStarCommands('test-slug');

      mockLookupEngineCommands.mockResolvedValue([]);
      const empty = await commandService.getCommandsWithStarCommands('test-slug');

      expect(empty.commands.map((c) => c.command)).toEqual(rejected.commands.map((c) => c.command));
      expect(empty.commands.length).toBeGreaterThan(1);
    });

    it('re-scans the disk on every call — only the roster is cached', async () => {
      setupDisk();
      mockLookupEngineCommands.mockResolvedValue([rosterEntry('compact')]);

      await commandService.getCommandsWithStarCommands('test-slug');
      const afterFirst = mockFs.readdir.mock.calls.length;
      await commandService.getCommandsWithStarCommands('test-slug');

      // `.claude/commands` and skills are what the user is editing right now, so
      // caching them would make workbench edits appear a TTL late.
      expect(mockFs.readdir.mock.calls.length).toBeGreaterThan(afterFirst);
    });

    // RU-03.3 v2 #16 — the prefix-stripped key alone folded DIFFERENT commands.
    describe('distinct commands that share a stripped name (RU-03.3 v2 #16)', () => {
      const diskCommand = (command: string, scope: 'project' | 'global' | 'plugin') => ({
        command,
        name: command.split(':').pop()!.replace(/^\//, ''),
        description: `${command} on disk`,
        category: 'command' as const,
        scope,
      });

      it('keeps a project /deploy and a plugin ops:deploy as two entries, in either roster order', async () => {
        setupDisk();
        const scan = vi.spyOn(commandService, 'scanClaudeCommands').mockResolvedValue([
          diskCommand('/deploy', 'project'),
          diskCommand('/ops:deploy', 'plugin'),
        ]);
        for (const roster of [['deploy', 'ops:deploy'], ['ops:deploy', 'deploy']]) {
          mockLookupEngineCommands.mockResolvedValue(roster.map((name) => rosterEntry(name)));
          const { commands } = await commandService.getCommandsWithStarCommands('test-slug');
          const deploys = commands.filter((c) => c.command.endsWith('deploy'));
          expect(deploys.map((c) => c.command).sort()).toEqual(['/deploy', '/ops:deploy']);
          expect(deploys.find((c) => c.command === '/ops:deploy')?.scope).toBe('plugin');
        }
        scan.mockRestore();
      });

      it('keeps two plugins\' review-pr apart', async () => {
        setupDisk();
        mockLookupEngineCommands.mockResolvedValue([rosterEntry('a:review-pr'), rosterEntry('b:review-pr')]);
        const { commands } = await commandService.getCommandsWithStarCommands('test-slug');
        expect(commands.filter((c) => c.command.endsWith('review-pr')).map((c) => c.command)).toEqual(['/a:review-pr', '/b:review-pr']);
      });

      // The two tests above hand the merge a disk list. This one goes through the
      // REAL plugin scan: the scan used to name a plugin's `commands/deploy.md` as a
      // bare `/deploy`, so the plugin entry collided with the project one on disk
      // and both roster names folded onto a single row.
      it('keeps them apart through the real plugin scan of installed_plugins.json', async () => {
        mockScanProjects.mockResolvedValue([mockProject]);
        const dirs: Record<string, string[]> = {
          '/Users/test/my-project/.claude/commands': ['deploy.md'],
          '/Users/test/.claude/plugins/ops/commands': ['deploy.md'],
          '/Users/test/.claude/plugins/a/commands': ['review-pr.md'],
          '/Users/test/.claude/plugins/b/commands': ['review-pr.md'],
        };
        const norm = (p: unknown) => String(p).replace(/\\/g, '/');
        mockFs.stat.mockImplementation(async (p: unknown) => {
          if (norm(p) in dirs) return { isDirectory: () => true } as import('fs').Stats;
          throw new Error('ENOENT');
        });
        mockFs.readdir.mockImplementation(async (p: unknown, opts?: unknown) => {
          const names = dirs[norm(p)] ?? [];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          if (!opts) return names as any;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return names.map((name) => ({ name, isFile: () => true, isDirectory: () => false })) as any;
        });
        mockFs.readFile.mockImplementation(async (p: unknown) => {
          if (norm(p).endsWith('/.claude/plugins/installed_plugins.json')) {
            return JSON.stringify({
              version: 2,
              plugins: {
                'ops@market': [{ scope: 'user', installPath: '/Users/test/.claude/plugins/ops' }],
                'a@market': [{ scope: 'user', installPath: '/Users/test/.claude/plugins/a' }],
                'b@market': [{ scope: 'user', installPath: '/Users/test/.claude/plugins/b' }],
              },
            });
          }
          return '';
        });

        for (const roster of [['deploy', 'ops:deploy'], ['ops:deploy', 'deploy']]) {
          mockLookupEngineCommands.mockResolvedValue([...roster, 'a:review-pr', 'b:review-pr'].map((name) => rosterEntry(name)));
          const { commands } = await commandService.getCommandsWithStarCommands('test-slug');
          const byCommand = new Map(commands.map((c) => [c.command, c]));
          expect(commands.filter((c) => c.command.endsWith('deploy')).map((c) => c.command).sort()).toEqual(['/deploy', '/ops:deploy']);
          expect(byCommand.get('/deploy')?.scope).toBe('project');
          expect(byCommand.get('/ops:deploy')?.scope).toBe('plugin');
          expect(commands.filter((c) => c.command.endsWith('review-pr')).map((c) => c.command)).toEqual(['/a:review-pr', '/b:review-pr']);
        }

        // With no roster the disk list is the palette: it must type the name the
        // engine invokes the plugin command under.
        mockLookupEngineCommands.mockResolvedValue(null);
        const { commands } = await commandService.getCommandsWithStarCommands('test-slug');
        expect(commands.map((c) => c.command).filter((c) => /deploy|review-pr/.test(c))).toEqual([
          '/deploy',
          '/ops:deploy',
          '/a:review-pr',
          '/b:review-pr',
        ]);
      });

      it('still folds a prefixed twin onto the bare name the roster also lists', async () => {
        setupDisk();
        mockLookupEngineCommands.mockResolvedValue([rosterEntry('create-board-issue'), rosterEntry('hammoc:create-board-issue')]);
        const { commands } = await commandService.getCommandsWithStarCommands('test-slug');
        expect(commands.filter((c) => c.command.endsWith('create-board-issue')).map((c) => c.command)).toEqual(['/create-board-issue']);
      });
    });

    // RU-03.3 v2 #17 — with no roster the disk list IS the palette.
    it('lists a skill present in both the project and the global directory once (no roster)', async () => {
      setupDisk();
      const scan = vi.spyOn(commandService, 'scanClaudeSkills').mockResolvedValue([
        { command: '/shared-skill', name: 'shared-skill', description: 'project copy', category: 'skill', scope: 'project' },
        { command: '/shared-skill', name: 'shared-skill', description: 'global copy', category: 'skill', scope: 'global' },
      ]);
      mockLookupEngineCommands.mockResolvedValue(null);

      const { commands } = await commandService.getCommandsWithStarCommands('test-slug');
      scan.mockRestore();
      const shared = commands.filter((c) => c.command === '/shared-skill');
      expect(shared).toHaveLength(1);
      expect(shared[0].scope).toBe('project');
    });
  });

  // RU-03.3 v2 #32 — `fs.readFile(…, 'utf-8')` keeps a UTF-8 BOM as a leading
  // U+FEFF, and the palette parser used to require `---` as the very first
  // character, so a BOM file read as "no frontmatter": folder name, default
  // description, and `user-invocable: false` ignored.
  describe('UTF-8 BOM frontmatter (RU-03.3 v2 #32)', () => {
    const BOM = '﻿';
    const norm = (p: unknown) => String(p).replace(/\\/g, '/');

    describe('parseSkillFrontmatter', () => {
      it('reads the fields of a BOM file (LF and CRLF)', () => {
        expect(commandService.parseSkillFrontmatter(`${BOM}---\nname: a\ndescription: d\n---\nbody\n`)).toEqual({ name: 'a', description: 'd' });
        expect(commandService.parseSkillFrontmatter(`${BOM}---\r\nname: a\r\ndescription: d\r\n---\r\nbody\r\n`)).toEqual({ name: 'a', description: 'd' });
      });

      it('keeps the no-frontmatter answers: plain file, missing block, empty block, broken YAML', () => {
        expect(commandService.parseSkillFrontmatter('---\nname: a\n---\n')).toEqual({ name: 'a' });
        expect(commandService.parseSkillFrontmatter('# no frontmatter\n')).toBeNull();
        expect(commandService.parseSkillFrontmatter(`${BOM}# no frontmatter\n`)).toBeNull();
        expect(commandService.parseSkillFrontmatter('---\n---\nbody\n')).toBeNull();
        expect(commandService.parseSkillFrontmatter(`${BOM}---\n---\nbody\n`)).toBeNull();
        expect(commandService.parseSkillFrontmatter('---\nname: [bad\n---\n')).toBeNull();
      });

      it('reads an unquoted value holding ": " the way Claude Code does (GroveSpec 0.30.1 skills)', () => {
        // Strict YAML refuses these blocks; the engine reads each such line's whole rest as the value.
        expect(commandService.parseSkillFrontmatter(
          '---\nname: grovespec-next\ndescription: Picks the next step. Two modes: by default it asks.\nuser-invocable: false\n---\nbody\n',
        )).toEqual({ name: 'grovespec-next', description: 'Picks the next step. Two modes: by default it asks.', 'user-invocable': false });
        expect(commandService.parseSkillFrontmatter(
          `${BOM}---\r\nname: x\r\ndescription: First: one, the "#2" #2 one\r\nargument-hint: mode: fast\r\n---\r\n`,
        )).toEqual({ name: 'x', description: 'First: one, the "#2" #2 one', 'argument-hint': 'mode: fast' });
        // Nothing to quote, or still broken once quoted: no frontmatter, as before.
        expect(commandService.parseSkillFrontmatter('---\nname: x\ndescription: Ends with key:\n---\n')).toBeNull();
        expect(commandService.parseSkillFrontmatter('---\nname: [bad\ndescription: a: b\n---\n')).toBeNull();
      });

      it('treats a BOM block whose YAML is not a mapping as no frontmatter', () => {
        expect(commandService.parseSkillFrontmatter(`${BOM}---\njust a line\n---\n`)).toBeNull();
        expect(commandService.parseSkillFrontmatter(`${BOM}---\n- a\n---\n`)).toBeNull();
      });
    });

    /** Global skills on disk, keyed by folder name. */
    function setupSkills(skills: Record<string, string>) {
      mockFs.stat.mockImplementation(async (p: unknown) => {
        const s = norm(p);
        if (s.endsWith('.bmad-core')) throw new Error('ENOENT');
        if (s.startsWith('/Users/test/.claude/skills/')) return { isDirectory: () => true } as import('fs').Stats;
        throw new Error('ENOENT');
      });
      mockFs.readdir.mockImplementation(async (p: unknown) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (norm(p) === '/Users/test/.claude/skills') return Object.keys(skills) as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return [] as any;
      });
      mockFs.readFile.mockImplementation(async (p: unknown) => {
        const m = /\/Users\/test\/\.claude\/skills\/([^/]+)\/SKILL\.md$/.exec(norm(p));
        if (m && m[1] in skills) return skills[m[1]];
        throw new Error('ENOENT');
      });
    }

    it('scans BOM skills with their name, description and user-invocable flag', async () => {
      setupSkills({
        'bom-sk': `${BOM}---\nname: renamed-sk\ndescription: My BOM skill\n---\n`,
        'bom-hidden': `${BOM}---\nname: bom-hidden\nuser-invocable: false\n---\n`,
        'bom-crlf': `${BOM}---\r\ndescription: CRLF BOM skill\r\n---\r\n`,
        'plain-sk': '---\ndescription: Plain skill\n---\n',
      });

      const result = await commandService.scanClaudeSkills('/fake/project');
      expect(result.map((s) => [s.command, s.description])).toEqual([
        ['/renamed-sk', 'My BOM skill'],
        ['/bom-crlf', 'CRLF BOM skill'],
        ['/plain-sk', 'Plain skill'],
      ]);
    });

    it('keeps a hidden BOM skill out of the palette and lists a renamed one by its name (no roster)', async () => {
      mockScanProjects.mockResolvedValue([{ ...mockProject, isBmadProject: false }]);
      setupSkills({
        'bom-sk': `${BOM}---\nname: renamed-sk\ndescription: My BOM skill\n---\n`,
        'bom-hidden': `${BOM}---\nuser-invocable: false\n---\n`,
      });
      mockLookupEngineCommands.mockResolvedValue(null);

      const { commands } = await commandService.getCommandsWithStarCommands('test-slug');
      const cmds = commands.map((c) => c.command);
      expect(cmds).toContain('/renamed-sk');
      expect(cmds).not.toContain('/bom-sk');
      expect(cmds).not.toContain('/bom-hidden');
    });

    it('merges the BOM skill file description onto the engine roster entry', async () => {
      mockScanProjects.mockResolvedValue([{ ...mockProject, isBmadProject: false }]);
      setupSkills({ 'bom-sk': `${BOM}---\nname: bom-sk\ndescription: My BOM skill\n---\n` });
      mockLookupEngineCommands.mockResolvedValue([{ name: 'bom-sk', description: 'engine text', argumentHint: '' }]);

      const { commands } = await commandService.getCommandsWithStarCommands('test-slug');
      expect(commands.find((c) => c.command === '/bom-sk')).toMatchObject({
        description: 'My BOM skill',
        category: 'skill',
        scope: 'global',
      });
    });

    it('reads the description of BOM commands in project, global and plugin directories', async () => {
      const dirs: Record<string, string[]> = {
        '/fake/project/.claude/commands': ['pbom.md'],
        '/Users/test/.claude/commands': ['bomcmd.md', 'plaincmd.md'],
        '/Users/test/.claude/plugins/ops/commands': ['deploy.md'],
      };
      const files: Record<string, string> = {
        '/fake/project/.claude/commands/pbom.md': `${BOM}---\ndescription: Project BOM command\n---\nbody\n`,
        '/Users/test/.claude/commands/bomcmd.md': `${BOM}---\r\ndescription: Global BOM command\r\n---\r\nbody\r\n`,
        '/Users/test/.claude/commands/plaincmd.md': '---\ndescription: Plain command desc\n---\nbody\n',
        '/Users/test/.claude/plugins/ops/commands/deploy.md': `${BOM}---\ndescription: Plugin BOM command\n---\nbody\n`,
        '/Users/test/.claude/plugins/installed_plugins.json': JSON.stringify({
          version: 2,
          plugins: { 'ops@market': [{ scope: 'user', installPath: '/Users/test/.claude/plugins/ops' }] },
        }),
      };
      mockFs.stat.mockImplementation(async (p: unknown) => {
        if (norm(p) in dirs) return { isDirectory: () => true } as import('fs').Stats;
        throw new Error('ENOENT');
      });
      mockFs.readdir.mockImplementation(async (p: unknown) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (dirs[norm(p)] ?? []).map((name) => ({ name, isFile: () => true, isDirectory: () => false })) as any;
      });
      mockFs.readFile.mockImplementation(async (p: unknown) => {
        const s = norm(p);
        if (s in files) return files[s];
        throw new Error('ENOENT');
      });

      const result = await commandService.scanClaudeCommands('/fake/project');
      expect(Object.fromEntries(result.map((c) => [c.command, c.description]))).toEqual({
        '/pbom': 'Project BOM command',
        '/bomcmd': 'Global BOM command',
        '/plaincmd': 'Plain command desc',
        '/ops:deploy': 'Plugin BOM command',
      });
    });
  });
});
