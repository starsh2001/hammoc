/**
 * Story 28.0.5: Harness workbench routes.
 * Mounted at /api/harness — independent of /api/projects because the user
 * scope (~/.claude) is not nested under any project.
 */

import { Router } from 'express';
import express from 'express';
import { harnessController } from '../controllers/harnessController.js';
import { harnessPluginController } from '../controllers/harnessPluginController.js';
import { harnessSkillController } from '../controllers/harnessSkillController.js';
import { harnessMcpController } from '../controllers/harnessMcpController.js';
import { harnessHookController } from '../controllers/harnessHookController.js';
import { harnessCommandController } from '../controllers/harnessCommandController.js';
import { harnessAgentController } from '../controllers/harnessAgentController.js';
import { harnessOutputStyleController } from '../controllers/harnessOutputStyleController.js';
import { harnessTranscriptRetentionController } from '../controllers/harnessTranscriptRetentionController.js';
import { harnessEngineJsonController } from '../controllers/harnessEngineJsonController.js';
import { claudeMdController } from '../controllers/claudeMdController.js';
import { harnessShareScopeController } from '../controllers/harnessShareScopeController.js';
import { harnessLintController } from '../controllers/harnessLintController.js';
import { harnessOnboardingController } from '../controllers/harnessOnboardingController.js';
import { harnessCodexHookController } from '../controllers/harnessCodexHookController.js';
import { harnessBundleController, handleBundleUpload } from '../controllers/harnessBundleController.js';
import { bmadCoreConfigController } from '../controllers/bmadCoreConfigController.js';
import { contextBuilderController } from '../controllers/contextBuilderController.js';
import { observabilityController } from '../controllers/observabilityController.js';
import { marketplaceController } from '../controllers/marketplaceController.js';
import { relocationProcessGuard, relocationWriteGuard } from '../middleware/relocationGuard.js';

const router = Router();

// Same body size as fileSystem routes (JSON envelopes can carry ~1MB source files).
// Story BS-35 (AC10): every body parser here is followed by the relocation write guard,
// so a project-scope write into a project being relocated is refused once its body
// (which names the project) has been parsed.
const largeBodyParser = [express.json({ limit: '5mb' }), relocationWriteGuard];

router.get('/list', harnessController.list);
router.get('/read', harnessController.read);
router.put('/write', largeBodyParser, harnessController.write);
router.post('/patch-structured', largeBodyParser, harnessController.patchStructured);

// Story 28.1 — plugin list / toggle (user scope only)
router.get('/plugins', harnessPluginController.list);
router.post('/plugins/toggle', [express.json({ limit: '32kb' }), relocationWriteGuard], harnessPluginController.toggle);

// Story 28.2 — skill list / read / update / copy + per-skill bundle file edit
// (+ delete — RU-11.1.1 v2 verify29 신규-A).
// The bundle routes are mounted *before* `/skills/:name` so the splat segment
// (`/bundle/*`) is matched first; otherwise Express would treat "bundle" as a
// `:name` value.
// Story 40.6 — bundled-skill enable/disable toggle (small body, plugins/toggle
// discipline). Mounted above the dynamic `:name` routes like the other literals.
router.post(
  '/skills/bundled-toggle',
  [express.json({ limit: '32kb' }), relocationWriteGuard],
  harnessSkillController.bundledToggle,
);
router.post('/skills/copy', largeBodyParser, harnessSkillController.copy);
router.get('/skills', harnessSkillController.list);
router.get('/skills/:name/bundle/*', harnessSkillController.readBundle);
router.put('/skills/:name/bundle/*', largeBodyParser, harnessSkillController.writeBundle);
router.get('/skills/:name', harnessSkillController.read);
router.put('/skills/:name', largeBodyParser, harnessSkillController.update);
router.delete('/skills/:name', largeBodyParser, harnessSkillController.delete);

// Story 28.3 — MCP list / read / update / copy / delete.
// `copy` lives above `/mcps/:name` so Express prefers the literal segment.
router.post('/mcps/copy', largeBodyParser, harnessMcpController.copy);
router.get('/mcps', harnessMcpController.list);
router.get('/mcps/:name', harnessMcpController.read);
router.put('/mcps/:name', largeBodyParser, harnessMcpController.update);
router.delete('/mcps/:name', largeBodyParser, harnessMcpController.delete);

// Story 28.4 — Hook list / read / create / update / copy / delete.
// `copy` and the splat-free POST live above `/hooks/:event/...` so Express
// prefers the literal segments.
router.post('/hooks/copy', largeBodyParser, harnessHookController.copy);
router.post('/hooks', largeBodyParser, harnessHookController.create);
router.get('/hooks', harnessHookController.list);
router.get('/hooks/:event/:groupIndex/:hookIndex', harnessHookController.read);
router.put('/hooks/:event/:groupIndex/:hookIndex', largeBodyParser, harnessHookController.update);
router.delete('/hooks/:event/:groupIndex/:hookIndex', largeBodyParser, harnessHookController.delete);

// Story 28.5 — Slash command list / read / create / update / copy / copy-directory / delete.
// path-as-glob — params[0] holds the full relative path (e.g. "BMad/agents/sm.md").
// Literal segments (`/commands/copy`, `/commands/copy-directory`) live above the
// splat so Express prefers them.
router.post('/commands/copy-directory', largeBodyParser, harnessCommandController.copyDirectory);
router.post('/commands/copy', largeBodyParser, harnessCommandController.copy);
// Story 30.7 (Task B.2) — env-ref replace endpoint. Must live above the
// splat so Express does not treat `replace-secret-with-env-ref` as a
// command relative path.
router.post(
  '/commands/replace-secret-with-env-ref',
  largeBodyParser,
  harnessCommandController.replaceSecretWithEnvRef,
);
router.post('/commands', largeBodyParser, harnessCommandController.create);
router.get('/commands', harnessCommandController.list);
router.get('/commands/*', harnessCommandController.read);
router.put('/commands/*', largeBodyParser, harnessCommandController.update);
router.delete('/commands/*', largeBodyParser, harnessCommandController.delete);

// Story 28.6 — Sub-agent list / read / create / update / copy / delete.
// Single-segment :name path param (flat-only — no recursive subdirectories per AC1.a).
// Literal `/agents/copy` and the splat-free POST live above the dynamic
// `:name` segment so Express prefers them.
router.post('/agents/copy', largeBodyParser, harnessAgentController.copy);
// Story 30.7 (Task B.2) — env-ref replace endpoint. Lives above the dynamic
// `:name` so Express does not match the literal as an agent name.
router.post(
  '/agents/replace-secret-with-env-ref',
  largeBodyParser,
  harnessAgentController.replaceSecretWithEnvRef,
);
router.post('/agents', largeBodyParser, harnessAgentController.create);
router.get('/agents', harnessAgentController.list);
router.get('/agents/:name', harnessAgentController.read);
router.put('/agents/:name', largeBodyParser, harnessAgentController.update);
router.delete('/agents/:name', largeBodyParser, harnessAgentController.delete);

// Story BS-27 — output style list / active-style apply (single `outputStyle` key patch).
router.get('/output-styles', harnessOutputStyleController.list);
router.put('/output-styles/active', [express.json({ limit: '32kb' }), relocationWriteGuard], harnessOutputStyleController.apply);

// Transcript retention — the user-scope `cleanupPeriodDays` key (same single-key patch).
router.get('/transcript-retention', harnessTranscriptRetentionController.get);
router.put('/transcript-retention', [express.json({ limit: '32kb' }), relocationWriteGuard], harnessTranscriptRetentionController.update);

// RU-10.1.2 v2 #18 — rewrite a file the engine skips (comments / trailing commas) in its format.
router.post('/engine-json/normalize', [express.json({ limit: '32kb' }), relocationWriteGuard], harnessEngineJsonController.normalize);

// Story 29.1 — CLAUDE.md (free-edit memory layer): two files only
// (project root + global). POST is a distinct create-empty path that fails
// with 409 if the file already exists (PUT-with-empty-content overwrite is
// intentionally a separate code path so client intent is preserved).
router.get('/claude-md', claudeMdController.read);
router.put('/claude-md', largeBodyParser, claudeMdController.write);
router.post('/claude-md', largeBodyParser, claudeMdController.create);

// Story 30.1 — Share-scope evaluator: classifies harness files as
// shared / local / fullyIgnored from `.gitignore` and derives the project
// Mode A/B verdict. Project scope only — `.gitignore` is irrelevant for
// the user-scope (`~/.claude`) tree.
router.get('/share-scope', harnessShareScopeController.evaluate);
// Story 30.7 (Task D.3) — append a pattern to the project `.gitignore`
// (idempotent). Used by the `SecretOnSharedDialog → Move to local` flow
// when the sibling pre-check detects `**/.claude/**/*.local.*` is missing.
router.post(
  '/share-scope/:projectSlug/append-gitignore',
  [express.json({ limit: '4kb' }), relocationWriteGuard],
  harnessShareScopeController.appendGitignore,
);

// Story 30.2 — Static harness lint: 7 rules across the 5 harness domains
// (skill / mcp / hook / command / agent). Returns LintIssue[] + the user's
// effective rule preferences (defaults merged with ~/.hammoc/preferences.json).
router.get('/lint', harnessLintController.evaluate);

// Story BS-29 — harness onboarding status: four read-only axes (git repository ·
// root `.gitignore` · root `CLAUDE.md` · project hooks) behind the overview banner.
// The git axis runs git in the project folder — refused while the project moves (RU-09.1.1 v2 #20).
router.get('/onboarding-status', relocationProcessGuard, harnessOnboardingController.status);

// Story BS-40 — Codex project hook approval: read Codex's verdict on the
// project's hooks (always 200 + availability) and record ONE confirmed item per
// POST through Codex's own config API. Writes pass the relocation guard
// (body.projectSlug); `smallBodyParser` is declared further down, hence the own array.
const codexHookBodyParser = [express.json({ limit: '16kb' }), relocationWriteGuard];
router.get('/codex-hooks', harnessCodexHookController.state);
router.post('/codex-hooks/approve', codexHookBodyParser, harnessCodexHookController.approve);
router.post('/codex-hooks/revoke', codexHookBodyParser, harnessCodexHookController.revoke);
router.post('/codex-hooks/trust-project', codexHookBodyParser, harnessCodexHookController.trustProject);

// Story 30.5 — Harness Export/Import bundle: 4 endpoints providing the
// server-side single source of truth for serializing a project's harness
// surface into a ZIP + manifest.json and back. Multipart upload is only
// required by the import-preview endpoint; the other three use JSON bodies.
router.post('/bundle/export', largeBodyParser, harnessBundleController.export);
router.post('/bundle/import/preview', handleBundleUpload, relocationWriteGuard, harnessBundleController.importPreview);
router.post('/bundle/import/apply', largeBodyParser, harnessBundleController.importApply);
router.get('/bundle/plugin-deps', harnessBundleController.pluginDeps);

// Story 31.1 — BMad core-config editor: read / AST-patch / raw-overwrite of a
// single project's `.bmad-core/core-config.yaml` (BMad projects only — the nav
// gate is client-side via `isBmadProject`). The `/raw` segment lives above the
// bare `:projectSlug` PATCH so Express does not treat `raw` as a slug value.
router.get('/bmad-config/:projectSlug', bmadCoreConfigController.read);
router.put('/bmad-config/:projectSlug/raw', largeBodyParser, bmadCoreConfigController.writeRaw);
router.patch('/bmad-config/:projectSlug', largeBodyParser, bmadCoreConfigController.patch);

// Story 31.2 — SessionStart context-builder: read / save+generate / disable the
// `.hammoc/context-builder.json` manifest and its generated `.mjs` + settings
// entry. Available on ALL projects (no BMad gate). The `/disable` segment lives
// above the bare `:projectSlug` PUT so Express does not treat `disable` as a
// slug value.
router.get('/context-builder/:projectSlug', contextBuilderController.read);
router.post('/context-builder/:projectSlug/disable', largeBodyParser, contextBuilderController.disable);
router.put('/context-builder/:projectSlug', largeBodyParser, contextBuilderController.write);
// Story 62.2: a person's accept / discard of a manifest changed outside Hammoc.
router.post('/context-builder/:projectSlug/external-change', largeBodyParser, contextBuilderController.resolveExternalChange);

// Story 31.3 — Observability: MCP call log (read-only aggregates + timeline) +
// token attribution + count_tokens proxy + global tokenizer preference.
// Available on ALL projects (no gate). The global `/tokenizer-pref` (no
// projectSlug) is mounted ABOVE the `:projectSlug` routes so Express does not
// treat `tokenizer-pref` as a slug. The MCP log has no write endpoint —
// records are appended by the streamCallbacks recorder.
const smallBodyParser = [express.json({ limit: '32kb' }), relocationWriteGuard];
router.get('/observability/tokenizer-pref', observabilityController.getTokenizerPref);
router.put('/observability/tokenizer-pref', smallBodyParser, observabilityController.setTokenizerPref);
router.get('/observability/:projectSlug/mcp-calls', observabilityController.mcpCalls);
router.get('/observability/:projectSlug/token-attribution', observabilityController.tokenAttribution);
router.post('/observability/:projectSlug/exact-count', smallBodyParser, observabilityController.exactCount);

// Story 31.4 — Plugin marketplace catalog (read-only). Single GET endpoint:
// the unified `plugins[]` catalog across registered marketplaces + installed
// join + per-market partial failures + installed_plugins.json format warning.
// No install/add POST — direct-install automation was dropped after spike #2
// (negative); installs are copy-only command guides (see sdk-upstream-issues.md
// §17·§18).
router.get('/marketplace/:projectSlug/catalog', marketplaceController.catalog);

export default router;
