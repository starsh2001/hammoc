/**
 * ISSUE-192: the MCP servers the settings configure for a working folder, read the way the engine
 * reads them at its start — for "reload MCP", which attaches to a running engine the servers added
 * since it started (`claude mcp add`, the harness workbench, a hand-edited `.mcp.json`).
 *
 * Sources and precedence (a later one wins a name):
 *  - user scope   — `mcpServers` of `~/.claude.json`
 *  - project      — the folder's `.mcp.json`, only the servers the person approved
 *                   (`enableAllProjectMcpServers` / `enabledMcpjsonServers`, minus
 *                   `disabledMcpjsonServers`, from the folder's entry in `~/.claude.json` and the
 *                   user / project / local settings files) — an unapproved one must not run
 *                   just because a reload was asked for
 *  - local scope  — `mcpServers` of the folder's entry in `~/.claude.json`
 *
 * An entry turned off with `enabled: false` is skipped, `${VAR}` / `${VAR:-default}` in string
 * values are expanded from the server's environment (the engine expands them in `.mcp.json`), and
 * only the transports a running engine can attach (stdio · sse · http) are returned.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { readEngineConfig, valueAt } from './engineConfigFile.js';
import { engineProjectKey, getUserHarnessRoot } from './harnessPaths.js';
import { parseJsoncDocument } from './structuredEditor.js';

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

async function readJsonFile(file: string): Promise<Json | null> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
  const doc = parseJsoncDocument(text);
  return doc.ok && isObject(doc.value) ? doc.value : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** `${VAR}` / `${VAR:-default}` in every string of a config value. */
export function expandEnvVars(value: unknown, env: NodeJS.ProcessEnv): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (whole, name: string, fallback: string | undefined) => {
      const v = env[name];
      if (v !== undefined && v !== '') return v;
      return fallback !== undefined ? fallback : whole;
    });
  }
  if (Array.isArray(value)) return value.map((v) => expandEnvVars(v, env));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnvVars(v, env)]));
  return value;
}

/** One settings entry as a config the engine can attach, or null (turned off, or a transport it cannot). */
export function toAttachableConfig(entry: unknown, env: NodeJS.ProcessEnv = process.env): McpServerConfig | null {
  if (!isObject(entry) || entry.enabled === false) return null;
  const { enabled: _enabled, ...rest } = entry;
  const type = rest.type ?? (typeof rest.command === 'string' ? 'stdio' : undefined);
  if (type === 'stdio') {
    if (typeof rest.command !== 'string' || rest.command.length === 0) return null;
  } else if (type === 'sse' || type === 'http') {
    if (typeof rest.url !== 'string' || rest.url.length === 0) return null;
  } else {
    return null;
  }
  return expandEnvVars(rest, env) as McpServerConfig;
}

function addServers(into: Map<string, McpServerConfig>, section: unknown, accept: (name: string) => boolean = () => true): void {
  if (!isObject(section)) return;
  for (const [name, entry] of Object.entries(section)) {
    if (!accept(name)) continue;
    const config = toAttachableConfig(entry);
    if (config) into.set(name, config);
    else into.delete(name);
  }
}

export async function readConfiguredMcpServers(workingDirectory: string): Promise<Record<string, McpServerConfig>> {
  const engineConfig = await readEngineConfig();
  const projectEntry = valueAt(engineConfig.value, ['projects', engineProjectKey(workingDirectory)]);
  const settingsFiles = await Promise.all([
    readJsonFile(path.join(getUserHarnessRoot(), 'settings.json')),
    readJsonFile(path.join(workingDirectory, '.claude', 'settings.json')),
    readJsonFile(path.join(workingDirectory, '.claude', 'settings.local.json')),
  ]);
  const approvalSources = [...settingsFiles, isObject(projectEntry) ? projectEntry : null].filter((s): s is Json => s !== null);
  const enableAll = approvalSources.some((s) => s.enableAllProjectMcpServers === true);
  const enabled = new Set(approvalSources.flatMap((s) => stringList(s.enabledMcpjsonServers)));
  const disabled = new Set(approvalSources.flatMap((s) => stringList(s.disabledMcpjsonServers)));
  const projectFile = await readJsonFile(path.join(workingDirectory, '.mcp.json'));

  const servers = new Map<string, McpServerConfig>();
  addServers(servers, engineConfig.value.mcpServers);
  addServers(servers, projectFile?.mcpServers, (name) => !disabled.has(name) && (enableAll || enabled.has(name)));
  addServers(servers, isObject(projectEntry) ? projectEntry.mcpServers : undefined);
  return Object.fromEntries(servers);
}
