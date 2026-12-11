/**
 * RU-09.1.1 v2 verify75 new-A (verdict #63): a project registered through a link whose link was
 * removed. The list leaves out a project whose path is gone, so its card went; registering the
 * real path was then refused as a slug collision with that very project — the folder at the slug
 * records the gone link spelling — so neither the project, its conversations nor the undo of its
 * move (only on the card) could be reached until the link was made again. Now Hammoc's own
 * records at the slug (the owner record naming the real folder) prove the folder is the real
 * path's: it is registered there. Another path of the slug is still refused (#5).
 * Real services, real junctions, the bundled tool; the home is the suite's sandbox (vitest.setup.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = os.homedir(); // the per-worker sandbox
process.env.CODEX_HOME = path.join(home, '.codex');
delete process.env.HAMMOC_HOME_OVERRIDE;

const { getProjectRelocationService } = await import('../projectRelocationService.js');
const { projectService } = await import('../projectService.js');
const { relocationGate } = await import('../projectRelocationGate.js');
const { guardedBaselineService } = await import('../guardedBaselineService.js');
const { encodeClaudeProjectSlug, projectSlugKey } = await import('../../utils/claudeProjectSlug.js');
const { engineProjectKey, getEngineConfigPath } = await import('../../utils/harnessPaths.js');

const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'gone-link-'));
const place = path.join(base, 'place');
const links: string[] = [];
const projectsDir = () => projectService.getClaudeProjectsDir();

function link(at: string): void {
  fs.symlinkSync(place, at, 'junction');
  links.push(at);
}

function unlink(at: string): void {
  fs.rmSync(at, { force: true, recursive: false });
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

/** A conversation the engine wrote for the project, in its folder under the real path's name. */
function conversation(real: string, id: string): void {
  const file = path.join(projectsDir(), encodeClaudeProjectSlug(real), `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', cwd: real, sessionId: id, message: { role: 'user', content: 'hi' } })}\n`);
}

/** Register `spelling` and use it once, as opening the project does (its settings are read). */
async function registerAndUse(spelling: string): Promise<string> {
  const { project } = await projectService.createProject({ path: spelling, methodology: 'none' });
  await projectService.getEffectivePermissionMode(spelling);
  return project.projectSlug;
}

async function cardsAt(slug: string) {
  return (await projectService.scanProjects()).filter((p) => projectSlugKey(p.projectSlug) === projectSlugKey(slug));
}

beforeAll(async () => {
  fs.mkdirSync(place, { recursive: true });
  await getProjectRelocationService(); // warm the lazily wired service (dynamic imports)
}, 120_000);

afterAll(() => {
  relocationGate.resetForTests();
  for (const at of links) unlink(at);
  fs.rmSync(base, { recursive: true, force: true });
});

describe('a project whose link is gone is registered at its real path (verify75 new-A)', { timeout: 120_000 }, () => {
  it('the real path is accepted, and the card, its conversations and its local engine settings come back', async () => {
    const via = path.join(base, 'via1');
    link(via);
    const real = path.join(place, 'One');
    fs.mkdirSync(real, { recursive: true });
    const slug = await registerAndUse(path.join(via, 'One'));
    expect(projectSlugKey(slug)).toBe(projectSlugKey(encodeClaudeProjectSlug(real)));
    conversation(real, 'c1');
    writeJson(getEngineConfigPath(), { projects: { [engineProjectKey(path.join(via, 'One'))]: { mcpServers: { local: { command: 'x' } } } } });

    unlink(via);
    expect(await cardsAt(slug)).toHaveLength(0);

    expect(await projectService.validatePath(real)).toMatchObject({ valid: true, isProject: false });
    const { project, isExisting } = await projectService.createProject({ path: real, methodology: 'none' });
    expect(isExisting).toBe(false);
    expect(projectSlugKey(project.projectSlug)).toBe(projectSlugKey(slug));
    const cards = await cardsAt(slug);
    expect(cards.map((p) => p.originalPath)).toEqual([real]);
    expect(cards[0].sessionCount).toBe(1);
    const config = JSON.parse(fs.readFileSync(getEngineConfigPath(), 'utf8'));
    expect(config.projects[engineProjectKey(real)]).toEqual({ mcpServers: { local: { command: 'x' } } });
    expect(config.projects[engineProjectKey(path.join(via, 'One'))]).toBeUndefined();
  });

  it('another path of the slug is still refused — the records name the other folder (#5)', async () => {
    const via = path.join(base, 'via2');
    link(via);
    const real = path.join(place, 'Two_app');
    const other = path.join(place, 'Two-app');
    fs.mkdirSync(real, { recursive: true });
    fs.mkdirSync(other, { recursive: true });
    expect(encodeClaudeProjectSlug(other)).toBe(encodeClaudeProjectSlug(real));
    const slug = await registerAndUse(path.join(via, 'Two_app'));

    unlink(via);
    expect(await cardsAt(slug)).toHaveLength(0);

    expect(await projectService.validatePath(other)).toMatchObject({ valid: false });
    await expect(projectService.createProject({ path: other, methodology: 'none' })).rejects.toMatchObject({ code: 'INVALID_PATH' });
    expect(await projectService.validatePath(real)).toMatchObject({ valid: true });
  });

  it('link and folder both gone: a new project at the real path is registered there and does not carry the old records on (verify76 new-A)', async () => {
    // The decision that the folder at the slug is this path's was asked again after the new
    // folder's records had been set aside — gone by then, the index kept the link's spelling, the
    // card stayed off the list and the registration ended in an internal error.
    const via = path.join(base, 'via5');
    link(via);
    const real = path.join(place, 'Five');
    fs.mkdirSync(real, { recursive: true });
    const slug = await registerAndUse(path.join(via, 'Five'));
    await projectService.updateProjectSettings(slug, { permissionModeOverride: 'plan' });
    expect(await projectService.getEffectivePermissionMode(path.join(via, 'Five'))).toBe('plan');

    unlink(via);
    fs.rmSync(real, { recursive: true, force: true });
    expect(await cardsAt(slug)).toHaveLength(0);

    expect(await projectService.validatePath(real)).toMatchObject({ valid: true, exists: false });
    const { project, isExisting } = await projectService.createProject({ path: real, methodology: 'none' });
    expect(isExisting).toBe(false);
    expect(project.originalPath).toBe(real);
    expect((await cardsAt(slug)).map((p) => p.originalPath)).toEqual([real]);
    expect(await projectService.validatePath(real)).toMatchObject({ valid: true, isProject: true });
    // A folder made just now does not carry on what the earlier project left: its accepted Plan
    // went aside with its baseline.
    expect(await projectService.getEffectivePermissionMode(real)).not.toBe('plan');
    const aside = fs.readdirSync(path.dirname(guardedBaselineService.dirFor(real)));
    expect(aside.some((n) => n.startsWith('.orphan-') && n.includes(path.basename(guardedBaselineService.dirFor(real))))).toBe(true);
  });

  it('a gone path nothing of Hammoc\'s names as this folder is still refused', async () => {
    // As a project on a drive that was unplugged: its folder records it, and no record says otherwise.
    const gone = path.join(base, 'unplugged', 'Three_app');
    const other = path.join(base, 'unplugged', 'Three-app');
    writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(gone), 'sessions-index.json'), { originalPath: gone, entries: [] });
    fs.mkdirSync(other, { recursive: true });
    expect(encodeClaudeProjectSlug(other)).toBe(encodeClaudeProjectSlug(gone));

    expect(await projectService.validatePath(other)).toMatchObject({ valid: false });
  });

  it('a moved project whose link is gone: registered again, then its move undone and registered again', async () => {
    const via = path.join(base, 'via3');
    link(via);
    const realFrom = path.join(place, 'Parent');
    const realTo = path.join(place, 'Parent-r');
    fs.mkdirSync(realFrom, { recursive: true });
    const fromSlug = await registerAndUse(path.join(via, 'Parent'));

    const service = await getProjectRelocationService();
    const started = await service.apply(fromSlug, { to: path.join(via, 'Parent-r') });
    expect(started).toMatchObject({ started: true });
    expect((await service.waitFor(started.relocationId!, 60_000))?.status).toBe('succeeded');
    const toSlug = encodeClaudeProjectSlug(realTo);
    expect(fs.existsSync(realTo)).toBe(true);
    conversation(realTo, 'c3');

    unlink(via);
    expect(await cardsAt(toSlug)).toHaveLength(0);

    // Registered at the real path: the card is back, and with it the move the card's dialog undoes.
    await projectService.createProject({ path: realTo, methodology: 'none' });
    expect((await cardsAt(toSlug)).map((p) => p.originalPath)).toEqual([realTo]);
    const [record] = await service.list({ projectSlug: toSlug });
    expect(record).toMatchObject({ status: 'done', undoable: true });

    const undone = await service.undo(record.journalId);
    expect(undone).toMatchObject({ started: true });
    expect((await service.waitFor(undone.relocationId!, 60_000))?.status).toBe('succeeded');
    expect(fs.existsSync(realFrom)).toBe(true);
    expect(fs.existsSync(realTo)).toBe(false);

    // Undone from the real path, the project stays at the real origin — not the gone link's spelling.
    const cards = await cardsAt(encodeClaudeProjectSlug(realFrom));
    expect(cards.map((p) => p.originalPath)).toEqual([realFrom]);
    expect(cards[0].sessionCount).toBe(1);
    expect(await projectService.validatePath(realFrom)).toMatchObject({ valid: true, isProject: true });
    expect(relocationGate.isActive()).toBe(false);
  });

  it('undone from a dialog left open after the link went, the real origin is registered the same way', async () => {
    const via = path.join(base, 'via4');
    link(via);
    const realFrom = path.join(place, 'Four');
    const realTo = path.join(place, 'Four-r');
    fs.mkdirSync(realFrom, { recursive: true });
    const fromSlug = await registerAndUse(path.join(via, 'Four'));

    const service = await getProjectRelocationService();
    const started = await service.apply(fromSlug, { to: path.join(via, 'Four-r') });
    expect((await service.waitFor(started.relocationId!, 60_000))?.status).toBe('succeeded');
    const [record] = await service.list({ projectSlug: encodeClaudeProjectSlug(realTo) });
    conversation(realTo, 'c4');

    unlink(via);
    const undone = await service.undo(record.journalId);
    expect((await service.waitFor(undone.relocationId!, 60_000))?.status).toBe('succeeded');
    expect(fs.existsSync(realFrom)).toBe(true);

    const slug = encodeClaudeProjectSlug(realFrom);
    if ((await cardsAt(slug)).length === 0) {
      // Given back the gone link's spelling, the card left again: its real path is no other project.
      expect(await projectService.validatePath(realFrom)).toMatchObject({ valid: true });
      await projectService.createProject({ path: realFrom, methodology: 'none' });
    }
    const cards = await cardsAt(slug);
    expect(cards.map((p) => p.originalPath)).toEqual([realFrom]);
    expect(cards[0].sessionCount).toBe(1);
    expect(relocationGate.isActive()).toBe(false);
  });
});
