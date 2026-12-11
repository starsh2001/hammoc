import { describe, it, expect } from 'vitest';
import os from 'node:os';
import {
  buildSystemPrompt,
  buildCodexInstructions,
  migrateSystemPrompt,
  resolveTemplateVariables,
  SECTION_COMMON,
  SECTION_SDK,
  SECTION_CLI,
  SECTION_BMAD,
  SECTION_CODEX_IDENTITY,
  SECTION_CODEX_QUESTIONS,
  LEGACY_DEFAULT_TEMPLATE,
} from '../workspaceContext.js';

describe('buildSystemPrompt', () => {
  it('SDK + BMad includes SECTION_COMMON, SECTION_SDK, and SECTION_BMAD', () => {
    const result = buildSystemPrompt('sdk', true);
    expect(result).toContain('# Hammoc Context');
    expect(result).toContain('## Engine: SDK');
    expect(result).toContain('## BMad Project');
    expect(result).not.toContain('## Engine: CLI');
  });

  it('SDK + non-BMad omits SECTION_BMAD', () => {
    const result = buildSystemPrompt('sdk', false);
    expect(result).toContain('## Engine: SDK');
    expect(result).not.toContain('## BMad Project');
  });

  it('CLI + BMad includes SECTION_CLI and SECTION_BMAD', () => {
    const result = buildSystemPrompt('cli', true);
    expect(result).toContain('## Engine: CLI');
    expect(result).toContain('## BMad Project');
    expect(result).not.toContain('## Engine: SDK');
  });

  it('CLI + non-BMad omits SECTION_BMAD', () => {
    const result = buildSystemPrompt('cli', false);
    expect(result).toContain('## Engine: CLI');
    expect(result).not.toContain('## BMad Project');
  });

  it('appends user area with separator when provided', () => {
    const result = buildSystemPrompt('sdk', true, 'custom instructions');
    expect(result).toContain('# Custom Instructions');
    expect(result).toContain('custom instructions');
  });

  it('omits separator when userArea is undefined', () => {
    const result = buildSystemPrompt('sdk', true);
    expect(result).not.toContain('# Custom Instructions');
  });

  it('omits separator when userArea is empty', () => {
    const result = buildSystemPrompt('sdk', true, '');
    expect(result).not.toContain('# Custom Instructions');
  });

  it('omits separator when userArea is whitespace-only', () => {
    const result = buildSystemPrompt('sdk', true, '   \n  ');
    expect(result).not.toContain('# Custom Instructions');
  });

  it('preserves {variable} placeholders for later resolution', () => {
    const result = buildSystemPrompt('sdk', false);
    expect(result).toContain('{homeDir}');
  });

  it('contains all section constants in correct order', () => {
    const result = buildSystemPrompt('sdk', true, 'my custom text');
    const commonIdx = result.indexOf(SECTION_COMMON);
    const sdkIdx = result.indexOf(SECTION_SDK);
    const bmadIdx = result.indexOf(SECTION_BMAD);
    const userIdx = result.indexOf('my custom text');
    expect(commonIdx).toBeLessThan(sdkIdx);
    expect(sdkIdx).toBeLessThan(bmadIdx);
    expect(bmadIdx).toBeLessThan(userIdx);
  });
});

describe('buildCodexInstructions (Story 44.6)', () => {
  it('assembles identity + BMad for a BMad project', () => {
    const result = buildCodexInstructions(true);
    expect(result).toContain('# Hammoc Context');
    expect(result).toContain('## BMad Project');
  });

  it('omits SECTION_BMAD for a non-BMad project', () => {
    const result = buildCodexInstructions(false);
    expect(result).toContain('# Hammoc Context');
    expect(result).not.toContain('## BMad Project');
  });

  it('appends user area with separator when provided, omits when absent/empty/whitespace', () => {
    expect(buildCodexInstructions(false, 'codex custom rules')).toContain('# Custom Instructions');
    expect(buildCodexInstructions(false, 'codex custom rules')).toContain('codex custom rules');
    expect(buildCodexInstructions(false)).not.toContain('# Custom Instructions');
    expect(buildCodexInstructions(false, '')).not.toContain('# Custom Instructions');
    expect(buildCodexInstructions(false, '  \n ')).not.toContain('# Custom Instructions');
  });

  it('tells Codex to ask with the question that waits, after the identity — unless questions are async', () => {
    const result = buildCodexInstructions(true, 'user text');
    expect(result).toContain(SECTION_CODEX_QUESTIONS);
    expect(result.indexOf(SECTION_CODEX_IDENTITY)).toBeLessThan(result.indexOf(SECTION_CODEX_QUESTIONS));
    expect(result.indexOf(SECTION_CODEX_QUESTIONS)).toBeLessThan(result.indexOf(SECTION_BMAD));
    expect(buildCodexInstructions(true, 'user text', true)).not.toContain('## Asking the User');
  });

  it('the identity section is always present even with no user area (injection is never skipped)', () => {
    const result = buildCodexInstructions(false, undefined);
    expect(result).toContain('You are running inside Hammoc');
    expect(result).toContain('{homeDir}/.hammoc/docs/manual/INDEX.md');
  });

  it('contains NO Claude-only vocabulary (engine-vocabulary separation pin)', () => {
    const full = buildCodexInstructions(true, 'user text');
    expect(full).not.toContain('Claude Code');
    expect(full).not.toContain('run_in_background');
    expect(full).not.toContain('--append-system-prompt');
    expect(full).not.toContain('Permission Modes');
    expect(full).not.toContain('## Engine: SDK');
    expect(full).not.toContain('## Engine: CLI');
  });

  it('speaks the Codex control vocabulary (approval × sandbox) and honest session capabilities', () => {
    const result = buildCodexInstructions(false);
    expect(result).toContain('untrusted / on-request / never');
    expect(result).toContain('read-only / workspace-write / danger-full-access');
    expect(result).toContain('rewind/checkpoint restore is not available');
  });

  it('is an independent string from SECTION_COMMON (content mirror, no constant sharing)', () => {
    expect(SECTION_CODEX_IDENTITY).not.toBe(SECTION_COMMON);
    const result = buildCodexInstructions(false);
    expect(result).not.toContain(SECTION_COMMON);
  });

  it('keeps {variable} placeholders for resolveTemplateVariables', () => {
    expect(buildCodexInstructions(false)).toContain('{homeDir}');
  });

  it('orders identity → bmad → user area', () => {
    const result = buildCodexInstructions(true, 'tail text');
    const idIdx = result.indexOf(SECTION_CODEX_IDENTITY);
    const bmadIdx = result.indexOf(SECTION_BMAD);
    const userIdx = result.indexOf('tail text');
    expect(idIdx).toBeLessThan(bmadIdx);
    expect(bmadIdx).toBeLessThan(userIdx);
  });
});

describe('migrateSystemPrompt', () => {
  it('returns none for undefined input', () => {
    const result = migrateSystemPrompt(undefined);
    expect(result.outcome).toBe('none');
    expect(result.customSystemPrompt).toBeUndefined();
  });

  it('clears exact match with legacy template', () => {
    const result = migrateSystemPrompt(LEGACY_DEFAULT_TEMPLATE);
    expect(result.outcome).toBe('exact-match');
    expect(result.customSystemPrompt).toBeUndefined();
  });

  it('extracts trailing content from prefix match', () => {
    const customized = LEGACY_DEFAULT_TEMPLATE + '\n\nMy custom additions';
    const result = migrateSystemPrompt(customized);
    expect(result.outcome).toBe('prefix-match');
    expect(result.customSystemPrompt).toBe('My custom additions');
  });

  it('keeps completely different content as-is with migration flag', () => {
    const result = migrateSystemPrompt('Totally custom prompt');
    expect(result.outcome).toBe('no-match');
    expect(result.customSystemPrompt).toBe('Totally custom prompt');
    expect(result._systemPromptMigrated).toBe(true);
  });
});

// RU-13.1 v2 #8: only the declared variables resolve — Object.prototype names in a user's
// instructions stay as written instead of turning into a function's source.
describe('resolveTemplateVariables', () => {
  it('leaves {constructor} / {toString} / {valueOf} untouched and still fills real variables', async () => {
    const result = await resolveTemplateVariables('{constructor} {toString} {valueOf} {homeDir}', os.tmpdir());
    expect(result.startsWith(`{constructor} {toString} {valueOf} ${os.homedir()}`)).toBe(true);
    expect(result).not.toContain('[native code]');
  });
});
