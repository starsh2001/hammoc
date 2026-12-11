/**
 * How the engine reads a plugin's MCP servers (RU-10.1.2 v2 #20 · #20 new-A). The MCP
 * panel (cards and entry reads) and the plugin panel (server counts) both read through
 * here, so they show the servers the engine loads from a plugin.
 */
import path from 'path';
import type { HarnessMcpServerConfig } from '@hammoc/shared';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The object-valued entries of a server map — null when the value is not an object. */
function serverMap(value: unknown): Record<string, HarnessMcpServerConfig> | null {
  if (!isRecord(value)) return null;
  const result: Record<string, HarnessMcpServerConfig> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (isRecord(entry)) result[name] = entry as HarnessMcpServerConfig;
  }
  return result;
}

/**
 * The servers of a plugin MCP file (`.mcp.json`, or a file the manifest names): the
 * content of an object `mcpServers` key, else the top-level map — the engine reads
 * both forms. null = not an object of servers.
 */
export function pluginMcpFileServers(parsed: unknown): Record<string, HarnessMcpServerConfig> | null {
  if (!isRecord(parsed)) return null;
  const wrapper = parsed.mcpServers;
  return serverMap(wrapper !== null && typeof wrapper === 'object' ? wrapper : parsed);
}

export type PluginManifestMcpPart =
  | { kind: 'inline'; servers: Record<string, HarnessMcpServerConfig> }
  | { kind: 'file'; absoluteFile: string };

/** An MCPB bundle source — a `.mcpb` path or a URL. */
function isMcpbSource(source: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(source) || source.toLowerCase().endsWith('.mcpb');
}

/**
 * The parts of a plugin manifest's `mcpServers` field as the engine reads them: an
 * object of servers, a path to a servers file inside the plugin, an MCPB bundle (path
 * or URL), or an array of those. MCPB bundles and paths out of the plugin folder are
 * left out — Hammoc cannot unpack a bundle, and the engine skips an out-of-folder
 * source. null = the field is none of these.
 */
export function pluginManifestMcpParts(field: unknown, installRoot: string): PluginManifestMcpPart[] | null {
  if (field === undefined) return [];
  const root = path.resolve(installRoot);
  const parts: PluginManifestMcpPart[] = [];
  for (const item of Array.isArray(field) ? field : [field]) {
    if (typeof item === 'string') {
      if (isMcpbSource(item)) continue;
      const absoluteFile = path.resolve(root, item);
      if (!absoluteFile.startsWith(root + path.sep)) continue;
      parts.push({ kind: 'file', absoluteFile });
      continue;
    }
    const servers = serverMap(item);
    if (!servers) return null;
    parts.push({ kind: 'inline', servers });
  }
  return parts;
}
