/**
 * Story 61.4 (SM decision 8): hammoc_project_methodology_install is R2 because the methodology
 * bundles it copies reach no permission surface — no Claude settings file, no MCP server list, no
 * Codex config, and no command / skill frontmatter that grants tools, adds MCP servers or hooks,
 * or sets a permission mode. Bundles change with each release; if one starts carrying such a
 * surface this test fails, and the install tool's grade must be looked at again (R3 / R4).
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { METHODOLOGY_DETECTION_REGISTRY } from '../methodologyRegistry.js';

const RESOURCES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../resources');
const FORBIDDEN_KEYS = ['allowed-tools', 'mcpServers', 'hooks', 'permissionMode'];
const REGRADE = 'the methodology bundle now reaches a permission surface — re-grade hammoc_project_methodology_install (Story 61.4 SM decision 8)';

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const abs = path.join(dir, name);
    return statSync(abs).isDirectory() ? [abs, ...walk(abs)] : [abs];
  });
}

function frontmatterKeys(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') return [];
  const end = lines.indexOf('---', 1);
  if (end < 0) return [];
  return lines.slice(1, end).map((l) => /^([A-Za-z][\w-]*)\s*:/.exec(l)?.[1]).filter((k): k is string => k !== undefined);
}

const bundles = METHODOLOGY_DETECTION_REGISTRY.flatMap(({ bundleDir }) =>
  readdirSync(path.join(RESOURCES, bundleDir)).map((version) => path.join(RESOURCES, bundleDir, version)),
);

describe('methodology bundles reach no permission surface (install stays R2)', () => {
  it('there are bundles to check', () => {
    expect(bundles.length).toBeGreaterThanOrEqual(METHODOLOGY_DETECTION_REGISTRY.length);
  });

  it.each(bundles.map((b) => [path.relative(RESOURCES, b), b]))('%s', (_label, bundle) => {
    const files = walk(bundle).map((abs) => path.relative(bundle, abs).split(path.sep).join('/'));
    const surfaces = files.filter((f) => /(^|\/)\.claude\/settings[^/]*\.json$/.test(f) || /(^|\/)\.mcp\.json$/.test(f) || /(^|\/)\.codex(\/|$)/.test(f));
    expect(surfaces, REGRADE).toEqual([]);
    const granted = files
      .filter((f) => f.endsWith('.md'))
      .flatMap((f) => frontmatterKeys(readFileSync(path.join(bundle, f), 'utf-8')).filter((k) => FORBIDDEN_KEYS.includes(k)).map((k) => `${f}: ${k}`));
    expect(granted, REGRADE).toEqual([]);
  });
});

// RU-04.1 v2 #18: Codex picks a skill implicitly from its description. A BMad
// agent wrapper whose description carries the persona's whenToUse ("Use for code
// implementation, debugging, …") matches ordinary requests and activates a
// persona that greets and HALTs instead of doing the task. The wrappers must
// answer only an explicit invocation — and keep the slash literal Hammoc's
// Codex launch path relies on.
describe('BMad Codex agent wrappers answer only an explicit invocation', () => {
  const bmadSkillDirs = readdirSync(path.join(RESOURCES, 'bmad-method')).flatMap((version) => {
    const skills = path.join(RESOURCES, 'bmad-method', version, '.agents', 'skills');
    return readdirSync(skills).filter((d) => d.startsWith('bmad-agents-')).map((d) => [d, path.join(skills, d)]);
  });

  it('there are agent wrappers to check', () => {
    expect(bmadSkillDirs.length).toBeGreaterThan(0);
  });

  it.each(bmadSkillDirs)('%s', (name, dir) => {
    const description = /^description: "(.*)"$/m.exec(readFileSync(path.join(dir, 'SKILL.md'), 'utf-8'))?.[1] ?? '';
    const agent = name.replace(/^bmad-agents-/, '');
    expect(description).toContain(`/BMad:agents:${agent}`);
    expect(description).toContain('Use ONLY when explicitly invoked');
    expect(description).not.toMatch(/\bUse (for|when you need)\b/);
  });
});
