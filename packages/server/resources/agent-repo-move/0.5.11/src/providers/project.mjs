// Agent configuration inside the repository that embeds its absolute path:
// permission rules in .claude/settings*.json, MCP server args in .mcp.json,
// Hammoc's Context Builder hook (.hammoc/hooks/*, plus the SessionStart
// command in .claude/settings.json) and project-scoped Codex config.
import path from 'node:path';
import { countLines, exists, sizeOf, walk } from '../fsx.mjs';
import { CODES, note } from '../errors.mjs';

const FIXED = ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json'];
const DOCS = ['CLAUDE.md', 'AGENTS.md', 'README.md'];

export async function planProject(ctx) {
  const ops = [];
  const notes = [];
  const root = ctx.opts.alreadyMoved ? ctx.to : ctx.from;
  const transform = (text) => ctx.ownRw.rewrite(text);

  const files = [];
  for (const rel of FIXED) if (await exists(path.join(root, rel))) files.push(rel);
  for (const dir of ['.hammoc/hooks', '.codex']) {
    for await (const f of walk(path.join(root, dir))) {
      if (dir === '.codex' && !f.endsWith('.toml')) continue;
      files.push(path.relative(root, f));
    }
  }
  for (const rel of files) {
    const count = await countLines(path.join(root, rel), transform);
    if (count) ops.push({ phase: 'rewrite', provider: 'project', kind: 'rewrite', file: path.join(ctx.to, rel), transform, count, bytes: await sizeOf(path.join(root, rel)), label: path.normalize(rel) });
  }

  for (const rel of DOCS) {
    const file = path.join(root, rel);
    if (!(await exists(file))) continue;
    const count = await countLines(file, transform);
    if (count) notes.push(note(CODES.DOCS_MENTION_OLD_PATH, 'info', 'project', `${rel} mentions the old path ${count} time(s); documentation is not rewritten.`, { path: file }));
  }

  return { ops, notes, summary: ops.length ? `${ops.length} config file(s)` : 'no absolute paths in agent config' };
}
