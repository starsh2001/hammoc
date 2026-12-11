/**
 * Tool utility tests - getToolIcon, formatDuration, getToolDetailParams
 * [Source: Story 7.2 - Task 4]
 */

import { describe, it, expect } from 'vitest';
import { getToolIcon, getToolDisplayName, formatDuration, getToolDisplayInfo, getToolExtraParams, parseToolChecklist, engineFailureReasonKey } from '../toolUtils';
import enChat from '../../locales/en/chat.json';
import {
  FileSearch,
  Pencil,
  FilePlus,
  Terminal,
  FolderSearch,
  Search,
  ListChecks,
  GitBranch,
  Wrench,
  Globe,
  ClipboardList,
  SearchCode,
} from 'lucide-react';

describe('getToolIcon', () => {
  it('returns FileSearch for Read', () => {
    expect(getToolIcon('Read')).toBe(FileSearch);
  });

  it('returns Pencil for Edit', () => {
    expect(getToolIcon('Edit')).toBe(Pencil);
  });

  it('returns FilePlus for Write', () => {
    expect(getToolIcon('Write')).toBe(FilePlus);
  });

  it('returns Terminal for Bash', () => {
    expect(getToolIcon('Bash')).toBe(Terminal);
  });

  it('returns FolderSearch for Glob', () => {
    expect(getToolIcon('Glob')).toBe(FolderSearch);
  });

  it('returns Search for Grep', () => {
    expect(getToolIcon('Grep')).toBe(Search);
  });

  it('returns ListChecks for TodoWrite', () => {
    expect(getToolIcon('TodoWrite')).toBe(ListChecks);
  });

  it('returns GitBranch for Agent', () => {
    expect(getToolIcon('Agent')).toBe(GitBranch);
  });

  it('returns GitBranch for Task (legacy)', () => {
    expect(getToolIcon('Task')).toBe(GitBranch);
  });

  it('returns ClipboardList for TaskOutput', () => {
    expect(getToolIcon('TaskOutput')).toBe(ClipboardList);
  });

  it('returns SearchCode for ToolSearch', () => {
    expect(getToolIcon('ToolSearch')).toBe(SearchCode);
  });

  it('returns Globe for WebSearch', () => {
    expect(getToolIcon('WebSearch')).toBe(Globe);
  });

  it('returns Globe for WebFetch', () => {
    expect(getToolIcon('WebFetch')).toBe(Globe);
  });

  it('returns Wrench for unknown tools (fallback)', () => {
    expect(getToolIcon('UnknownTool')).toBe(Wrench);
    expect(getToolIcon('')).toBe(Wrench);
  });
});

describe('formatDuration', () => {
  it('formats sub-second durations', () => {
    expect(formatDuration(300)).toBe('0.3s');
    expect(formatDuration(50)).toBe('0.1s');
    expect(formatDuration(0)).toBe('0.0s');
  });

  it('formats durations between 1-60 seconds', () => {
    expect(formatDuration(2500)).toBe('2.5s');
    expect(formatDuration(10000)).toBe('10.0s');
    expect(formatDuration(59940)).toBe('59.9s');
  });

  // RU-03.2.3 v2 #13: rounding never shows a unit's next step
  it('rounds up to the next unit instead of "60.0s" or "1m 60s"', () => {
    expect(formatDuration(59960)).toBe('1m 0s');
    expect(formatDuration(59999)).toBe('1m 0s');
    expect(formatDuration(119600)).toBe('2m 0s');
    expect(formatDuration(3599700)).toBe('60m 0s');
  });

  it('formats durations of 60 seconds or more', () => {
    expect(formatDuration(60000)).toBe('1m 0s');
    expect(formatDuration(83000)).toBe('1m 23s');
    expect(formatDuration(125000)).toBe('2m 5s');
  });
});

describe('getToolDisplayInfo', () => {
  it('returns file_path for Read tool', () => {
    expect(getToolDisplayInfo('Read', { file_path: '/src/index.ts' })).toBe('/src/index.ts');
  });

  it('returns description for Bash tool when available', () => {
    expect(getToolDisplayInfo('Bash', { command: 'ls -la', description: 'List files' })).toBe('List files');
  });

  it('returns command for Bash tool when no description', () => {
    expect(getToolDisplayInfo('Bash', { command: 'ls -la' })).toBe('ls -la');
  });

  it('returns pattern as primary for Glob tool', () => {
    expect(getToolDisplayInfo('Glob', { pattern: '**/*.ts', path: '/src' })).toBe('**/*.ts');
  });

  it('returns pattern as primary for Grep tool', () => {
    expect(getToolDisplayInfo('Grep', { pattern: 'import.*from', path: '/src' })).toBe('import.*from');
  });

  it('returns description for Agent tool', () => {
    expect(getToolDisplayInfo('Agent', { description: 'Search codebase', prompt: 'Find all usages', subagent_type: 'Explore' })).toBe('Search codebase');
  });

  it('returns description for Task tool (legacy)', () => {
    expect(getToolDisplayInfo('Task', { description: 'Search codebase', prompt: 'Find all usages', subagent_type: 'Explore' })).toBe('Search codebase');
  });

  it('returns task_id for TaskOutput tool', () => {
    expect(getToolDisplayInfo('TaskOutput', { task_id: 'abc123', block: true, timeout: 30000 })).toBe('abc123');
  });

  it('returns query for ToolSearch tool', () => {
    expect(getToolDisplayInfo('ToolSearch', { query: 'select:NotebookEdit', max_results: 5 })).toBe('select:NotebookEdit');
  });

  it('returns query for WebSearch tool', () => {
    expect(getToolDisplayInfo('WebSearch', { query: 'React hooks best practices' })).toBe('React hooks best practices');
  });

  it('returns url for WebFetch tool', () => {
    expect(getToolDisplayInfo('WebFetch', { url: 'https://example.com/api' })).toBe('https://example.com/api');
  });

  it('returns null when input is undefined', () => {
    expect(getToolDisplayInfo('Read', undefined)).toBeNull();
  });

  it('falls back through priority for non-Glob/Grep tools', () => {
    expect(getToolDisplayInfo('Unknown', { path: '/foo', pattern: 'bar' })).toBe('/foo');
  });
});

describe('getToolExtraParams', () => {
  it('returns path for Glob tool', () => {
    expect(getToolExtraParams('Glob', { pattern: '**/*.ts', path: '/src' })).toEqual([
      { label: 'path', value: '/src' },
    ]);
  });

  it('returns path for Grep tool', () => {
    expect(getToolExtraParams('Grep', { pattern: 'import', path: '/src' })).toEqual([
      { label: 'path', value: '/src' },
    ]);
  });

  it('returns agent, model, and prompt for Agent tool', () => {
    expect(getToolExtraParams('Agent', { description: 'Search', subagent_type: 'Explore', model: 'haiku', prompt: 'Find usages' })).toEqual([
      { label: 'agent', value: 'Explore' },
      { label: 'model', value: 'haiku' },
      { label: 'prompt', value: 'Find usages' },
    ]);
  });

  it('returns agent, model, and prompt for Task tool (legacy)', () => {
    expect(getToolExtraParams('Task', { description: 'Search', subagent_type: 'Explore', model: 'haiku', prompt: 'Find usages' })).toEqual([
      { label: 'agent', value: 'Explore' },
      { label: 'model', value: 'haiku' },
      { label: 'prompt', value: 'Find usages' },
    ]);
  });

  it('returns only agent for Agent tool without model/prompt', () => {
    expect(getToolExtraParams('Agent', { description: 'Search', subagent_type: 'Bash' })).toEqual([
      { label: 'agent', value: 'Bash' },
    ]);
  });

  it('returns full prompt without truncation for Agent tool', () => {
    const longPrompt = 'A'.repeat(500);
    const result = getToolExtraParams('Agent', { description: 'Search', subagent_type: 'Explore', prompt: longPrompt });
    const promptParam = result?.find(p => p.label === 'prompt');
    expect(promptParam?.value).toBe(longPrompt);
  });

  it('returns IN for Bash tool when description is primary', () => {
    expect(getToolExtraParams('Bash', { command: 'npm test', description: 'Run tests' })).toEqual([
      { label: 'IN', value: 'npm test' },
    ]);
  });

  it('returns null for Bash tool without description (command is primary)', () => {
    expect(getToolExtraParams('Bash', { command: 'npm test' })).toBeNull();
  });

  it('returns null when no extra params exist', () => {
    expect(getToolExtraParams('Glob', { pattern: '**/*.ts' })).toBeNull();
  });

  it('returns null for non-Glob/Grep/Agent/Bash tools', () => {
    expect(getToolExtraParams('Read', { file_path: '/foo', path: '/bar' })).toBeNull();
  });

  it('returns null when input is undefined', () => {
    expect(getToolExtraParams('Glob', undefined)).toBeNull();
  });
});

describe('codex-native tool presentation (Epic 41, Story 41.4)', () => {
  it('maps codex identifiers to friendly labels (no raw snake_case)', () => {
    expect(getToolDisplayName('command_execution')).toBe('Command');
    expect(getToolDisplayName('file_change')).toBe('File Change');
    expect(getToolDisplayName('request_user_input')).toBe('User Input Request');
    expect(getToolDisplayName('mcp_tool_call')).toBe('MCP Tool');
  });

  it('assigns dedicated icons to codex tool names (not the generic wrench)', () => {
    // command_execution shares the Bash terminal icon; file_change/request get their own
    expect(getToolIcon('command_execution')).toBe(getToolIcon('Bash'));
    expect(getToolIcon('file_change')).not.toBe(getToolIcon('unknown-tool'));
    expect(getToolIcon('request_user_input')).not.toBe(getToolIcon('unknown-tool'));
  });

  it('shows the command line as primary info for command_execution', () => {
    expect(getToolDisplayInfo('command_execution', { command: 'node -p 1', cwd: 'D:\\work' })).toBe('node -p 1');
  });

  it('shows the program a restored exec card ran', () => {
    expect(getToolDisplayInfo('exec', { input: 'text(await tools.exec_command({cmd:"ls"}));' }))
      .toBe('text(await tools.exec_command({cmd:"ls"}));');
  });

  it('shows changed path(s) for file_change from the changes array', () => {
    expect(
      getToolDisplayInfo('file_change', { changes: [{ path: 'a.txt', kind: { type: 'add' }, diff: 'x' }] }),
    ).toBe('a.txt');
    expect(
      getToolDisplayInfo('file_change', {
        changes: [
          { path: 'a.txt', kind: { type: 'add' }, diff: 'x' },
          { path: 'b.txt', kind: { type: 'update' }, diff: 'y' },
        ],
      }),
    ).toBe('a.txt (+1)');
  });

  // The adapter used to translate only three item types, so these tools reached
  // the UI with no name of their own once it stopped dropping them.
  it('labels the tool types the adapter previously dropped', () => {
    expect(getToolDisplayName('image_generation')).toBe('Image Generation');
    expect(getToolDisplayName('web_search')).toBe('Web Search');
    expect(getToolDisplayName('image_view')).toBe('View Image');
    expect(getToolDisplayName('dynamic_tool_call')).toBe('Plugin Tool');
    // The rollout-side name for the same tool (history restore path)
    expect(getToolDisplayName('imagegen')).toBe('Image Generation');
  });

  it('identifies an MCP call by its server and tool, not the generic label', () => {
    expect(getToolDisplayInfo('mcp_tool_call', { server: 'playwright', tool: 'browser_snapshot' }))
      .toBe('playwright · browser_snapshot');
    expect(getToolDisplayInfo('mcp_tool_call', { tool: 'browser_snapshot' })).toBe('browser_snapshot');
  });

  it('shows the query for a web search and the namespace for a plugin tool', () => {
    expect(getToolDisplayInfo('web_search', { query: 'codex schema' })).toBe('codex schema');
    expect(getToolDisplayInfo('dynamic_tool_call', { namespace: 'image_gen', tool: 'imagegen' }))
      .toBe('image_gen.imagegen');
  });

  it('gives the image tools their own icon rather than the generic wrench', () => {
    expect(getToolIcon('image_generation')).not.toBe(getToolIcon('unknown-tool'));
    expect(getToolIcon('imagegen')).toBe(getToolIcon('image_generation'));
    expect(getToolIcon('web_search')).toBe(getToolIcon('WebSearch'));
  });
});

describe('getToolDisplayName', () => {
  it('returns override for TodoWrite', () => {
    expect(getToolDisplayName('TodoWrite')).toBe('Update Todos');
  });

  it('returns friendly labels for the task-list tools', () => {
    expect(getToolDisplayName('TaskCreate')).toBe('Create Task');
    expect(getToolDisplayName('TaskList')).toBe('Task List');
    expect(getToolDisplayName('TaskGet')).toBe('Get Task');
    expect(getToolDisplayName('TaskUpdate')).toBe('Update Task');
  });

  it('returns original name for non-overridden tools', () => {
    expect(getToolDisplayName('Read')).toBe('Read');
    expect(getToolDisplayName('Bash')).toBe('Bash');
  });

  it('returns empty string for empty input', () => {
    expect(getToolDisplayName('')).toBe('');
  });
});

describe('parseToolChecklist', () => {
  it('assigns the ListChecks icon to the task-list tools', () => {
    expect(getToolIcon('TaskCreate')).toBe(ListChecks);
    expect(getToolIcon('TaskList')).toBe(ListChecks);
    expect(getToolIcon('TaskGet')).toBe(ListChecks);
    expect(getToolIcon('TaskUpdate')).toBe(ListChecks);
  });

  describe('TodoWrite (from input)', () => {
    it('maps the todos array to checklist rows regardless of result', () => {
      const items = parseToolChecklist('TodoWrite', {
        todos: [
          { content: 'First', status: 'completed' },
          { content: 'Second', status: 'in_progress' },
          { content: 'Third', status: 'pending' },
        ],
      });
      expect(items).toEqual([
        { content: 'First', status: 'completed' },
        { content: 'Second', status: 'in_progress' },
        { content: 'Third', status: 'pending' },
      ]);
    });

    it('normalizes unknown/missing status to pending', () => {
      const items = parseToolChecklist('TodoWrite', { todos: [{ content: 'x' }] });
      expect(items).toEqual([{ content: 'x', status: 'pending' }]);
    });

    it('returns null for empty or missing todos', () => {
      expect(parseToolChecklist('TodoWrite', { todos: [] })).toBeNull();
      expect(parseToolChecklist('TodoWrite', {})).toBeNull();
    });
  });

  describe('TaskList (from result text)', () => {
    it('parses "#id [status] subject" lines, preserving brackets inside the subject', () => {
      const output = '#1 [in_progress] [probe] verify output\n#2 [pending] second task';
      expect(parseToolChecklist('TaskList', {}, output)).toEqual([
        { id: '1', content: '[probe] verify output', status: 'in_progress' },
        { id: '2', content: 'second task', status: 'pending' },
      ]);
    });

    it('ignores lines whose bracket token is not a known status', () => {
      const output = '#1 [pending] real task\nsome stray log line\n#2 [bogus] not a status';
      expect(parseToolChecklist('TaskList', {}, output)).toEqual([
        { id: '1', content: 'real task', status: 'pending' },
      ]);
    });

    it('returns null when there is no output or no parseable line', () => {
      expect(parseToolChecklist('TaskList', {}, undefined)).toBeNull();
      expect(parseToolChecklist('TaskList', {}, 'No tasks yet.')).toBeNull();
    });
  });

  describe('TaskCreate', () => {
    it('parses the created task from the result text (pending)', () => {
      const items = parseToolChecklist('TaskCreate', { subject: 'x' }, 'Task #7 created successfully: Build the parser');
      expect(items).toEqual([{ id: '7', content: 'Build the parser', status: 'pending' }]);
    });

    it('falls back to the requested subject before the result arrives', () => {
      expect(parseToolChecklist('TaskCreate', { subject: 'Build the parser' }, undefined)).toEqual([
        { content: 'Build the parser', status: 'pending' },
      ]);
    });

    it('returns null with neither result nor subject', () => {
      expect(parseToolChecklist('TaskCreate', {}, undefined)).toBeNull();
    });
  });

  describe('TaskGet', () => {
    it('parses subject + status from the detail block', () => {
      const output = 'Task #2: [probe] second task\nStatus: completed\nDescription: whatever';
      expect(parseToolChecklist('TaskGet', {}, output)).toEqual([
        { id: '2', content: '[probe] second task', status: 'completed' },
      ]);
    });

    it('defaults to pending when the Status line is absent', () => {
      expect(parseToolChecklist('TaskGet', {}, 'Task #3: lonely subject')).toEqual([
        { id: '3', content: 'lonely subject', status: 'pending' },
      ]);
    });
  });

  it('returns null for TaskUpdate (result carries no subject) and unrelated tools', () => {
    expect(parseToolChecklist('TaskUpdate', { taskId: '1', status: 'in_progress' }, 'Updated task #1 status')).toBeNull();
    expect(parseToolChecklist('Bash', { command: 'ls' }, 'file listing')).toBeNull();
  });
});

// RU-08 v2 #42 — the server writes this sentence (codexToolFailureReason); the
// client recognises the same text to translate it. Both sides assert the literal.
describe('engineFailureReasonKey', () => {
  const STILL_RUNNING = 'Still running when the turn ended, so it was stopped.';

  it('maps the server\'s "still running when the turn ended" reason to its translation key', () => {
    expect(engineFailureReasonKey(STILL_RUNNING)).toBe('tool.failureReason.stillRunningAtTurnEnd');
    expect(enChat.tool.failureReason.stillRunningAtTurnEnd).toBe(STILL_RUNNING);
  });

  it('leaves any other text alone (control)', () => {
    expect(engineFailureReasonKey('Ended without output or an exit code — the command was interrupted.')).toBeUndefined();
    expect(engineFailureReasonKey(`boom: ${STILL_RUNNING}`)).toBeUndefined();
    expect(engineFailureReasonKey(undefined)).toBeUndefined();
  });
});
