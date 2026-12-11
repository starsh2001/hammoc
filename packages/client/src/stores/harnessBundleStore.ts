/**
 * Story 30.6 (Task B): client store for the harness Export/Import bundle
 * workbench dialogs.
 *
 * Single source of truth for:
 *   - Export dialog open state + per-section toggles + secrets policy radio +
 *     the included-explicit acknowledgement checkbox + pre-fetched plugin deps.
 *   - Import dialog open state + the 4-step wizard cursor + the entire
 *     `ImportPreviewResponse` (preserves `bundleToken` so apply can echo it) +
 *     per-item action selectbox + the included-explicit incoming acknowledge.
 *
 * Patterns follow `harnessLintStore.ts` (Story 30.2) — the dialogs subscribe
 * to `*DialogOpen` flags instead of receiving open/onClose props, so the
 * dialog lifecycle stays inside this store.
 */

import { create } from 'zustand';
import {
  BUNDLE_SECTIONS,
  type BundleItemDomain,
  type BundlePluginRef,
  type BundleSection,
  type ImportApplySummary,
  type ImportItemAction,
  type ImportPreviewResponse,
  type SecretsPolicy,
} from '@hammoc/shared';
import {
  exportBundle,
  fetchPluginDeps,
  importApply,
  importPreview,
} from '../services/api/harnessBundleApi';
import { triggerBlobDownload } from '../utils/downloadFile';
import { useHarnessSkillStore } from './harnessSkillStore';
import { useHarnessCommandStore } from './harnessCommandStore';
import { useHarnessAgentStore } from './harnessAgentStore';
import { useHarnessHookStore } from './harnessHookStore';
import { useHarnessMcpStore } from './harnessMcpStore';
import { useClaudeMdStore } from './claudeMdStore';
import { useBmadCoreConfigStore } from './bmadCoreConfigStore';
import { useHarnessShareScopeStore } from './harnessShareScopeStore';

/**
 * Wizard cursor for the Import dialog. Matches the 4-step flow in AC3.a:
 *   1. `select` — drop / browse for a ZIP
 *   2. `scanning` — preview request in flight
 *   3. `preview` — dry-run results with per-item action selectboxes
 *   4. `applying` — apply request in flight (success closes the dialog)
 */
export type ImportWizardStep = 'select' | 'scanning' | 'preview' | 'applying';

export interface BundleExportConfig {
  includes: BundleSection[];
  secretsPolicy: SecretsPolicy;
  acknowledgedSecretInclusion: boolean;
}

const DEFAULT_EXPORT_CONFIG: BundleExportConfig = {
  includes: [...BUNDLE_SECTIONS],
  secretsPolicy: 'excluded',
  acknowledgedSecretInclusion: false,
};

export interface ExportSuccessPayload {
  filename: string;
  hadPlaintextSecrets: boolean;
}

interface HarnessBundleStoreState {
  // Export ---------------------------------------------------------------
  exportDialogOpen: boolean;
  exportConfig: BundleExportConfig;
  exportPluginDeps: BundlePluginRef[];
  isExporting: boolean;
  /** Filled when `executeExport` resolves so the dialog can fire its toast. */
  lastExportSuccess: ExportSuccessPayload | null;

  // Import ---------------------------------------------------------------
  importDialogOpen: boolean;
  importStep: ImportWizardStep;
  importPreviewResponse: ImportPreviewResponse | null;
  importItemActions: Record<string, ImportItemAction>;
  /** included-explicit incoming bundle requires an explicit acknowledge. */
  importAcknowledged: boolean;
  isImporting: boolean;
  lastImportSummary: ImportApplySummary | null;

  // Shared ---------------------------------------------------------------
  error: string | null;

  // Actions --------------------------------------------------------------
  openExport(projectSlug: string): Promise<void>;
  toggleSection(section: BundleSection, included: boolean): void;
  setSecretsPolicy(policy: SecretsPolicy): void;
  setAcknowledgedSecretInclusion(v: boolean): void;
  /**
   * `includes`: the sections the dialog shows checked — a section it hides is
   * never sent, though the default selection holds every section (RU-11.3 v2 #8).
   */
  executeExport(projectSlug: string, includes?: BundleSection[]): Promise<void>;
  clearExportSuccess(): void;

  openImport(): void;
  loadImportPreview(projectSlug: string, file: File): Promise<void>;
  acknowledgeImport(): void;
  setItemAction(itemId: string, action: ImportItemAction): void;
  applyBulkAction(action: 'overwrite' | 'skip' | 'addOnly'): void;
  executeImport(projectSlug: string): Promise<void>;
  clearImportSummary(): void;

  close(): void;
}

/**
 * Builds the per-item action map from a preview response — keys are the
 * `<domain>:<identity>` composite that the server expects in the apply
 * request body (matches `ImportApplyRequest.itemActions`).
 */
function buildItemActionsFromPreview(
  preview: ImportPreviewResponse,
): Record<string, ImportItemAction> {
  const out: Record<string, ImportItemAction> = {};
  for (const item of preview.preview.items) {
    out[`${item.domain}:${item.identity}`] = item.defaultAction;
  }
  return out;
}

/**
 * The apply is this tab's own write, so the server's watcher tells every tab but
 * this one (`017f8f78`) — the workbench's open lists would keep the old cards.
 * Like an editor save, the apply re-reads what it wrote: each domain that got a
 * file, and the share scope (the new files' badges) (RU-11.3 v2 #26). The lint
 * follows the re-read lists (RU-11.3 v2 #2).
 */
function reloadAppliedLists(projectSlug: string, summary: ImportApplySummary): void {
  const written = new Set<BundleItemDomain>();
  for (const r of summary.results) if (r.status !== 'skipped') written.add(r.domain);
  if (written.size === 0) return;
  if (written.has('skill')) void useHarnessSkillStore.getState().load(projectSlug);
  if (written.has('command')) void useHarnessCommandStore.getState().load(projectSlug);
  if (written.has('agent')) void useHarnessAgentStore.getState().load(projectSlug);
  if (written.has('hook')) void useHarnessHookStore.getState().load(projectSlug);
  if (written.has('mcp')) void useHarnessMcpStore.getState().load(projectSlug);
  if (written.has('claude-md')) void useClaudeMdStore.getState().load('project', projectSlug);
  if (written.has('bmad') && useBmadCoreConfigStore.getState().projectSlug === projectSlug) {
    void useBmadCoreConfigStore.getState().load(projectSlug);
  }
  void useHarnessShareScopeStore.getState().reloadAll(projectSlug);
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

// Each opening of a dialog (and each bundle scanned) is a generation; an answer
// for an older one is dropped. A scan that finished after another file was chosen
// put that other bundle's preview and token under the file shown (RU-11.3 v2 #7),
// and an export answered after Cancel still downloaded the ZIP (#9).
let importGeneration = 0;
let exportGeneration = 0;

export const useHarnessBundleStore = create<HarnessBundleStoreState>((set, get) => ({
  exportDialogOpen: false,
  exportConfig: { ...DEFAULT_EXPORT_CONFIG, includes: [...DEFAULT_EXPORT_CONFIG.includes] },
  exportPluginDeps: [],
  isExporting: false,
  lastExportSuccess: null,

  importDialogOpen: false,
  importStep: 'select',
  importPreviewResponse: null,
  importItemActions: {},
  importAcknowledged: false,
  isImporting: false,
  lastImportSummary: null,

  error: null,

  async openExport(projectSlug) {
    const generation = ++exportGeneration;
    set({
      exportDialogOpen: true,
      exportConfig: { ...DEFAULT_EXPORT_CONFIG, includes: [...DEFAULT_EXPORT_CONFIG.includes] },
      exportPluginDeps: [],
      lastExportSuccess: null,
      error: null,
    });
    try {
      const result = await fetchPluginDeps(projectSlug);
      if (generation !== exportGeneration) return;
      set({ exportPluginDeps: result.pluginDependencies });
    } catch (err) {
      if (generation !== exportGeneration) return;
      // Plugin deps prefetch failing should not block the dialog — surface
      // as a non-blocking error so the export can still proceed.
      set({ error: extractErrorMessage(err) });
    }
  },

  toggleSection(section, included) {
    const current = get().exportConfig;
    const includes = included
      ? Array.from(new Set([...current.includes, section]))
      : current.includes.filter((s) => s !== section);
    set({ exportConfig: { ...current, includes } });
  },

  setSecretsPolicy(policy) {
    const current = get().exportConfig;
    // Switching away from included-explicit always resets the ack flag so a
    // stale acknowledgement can never carry over.
    const ack = policy === 'included-explicit' ? current.acknowledgedSecretInclusion : false;
    set({
      exportConfig: { ...current, secretsPolicy: policy, acknowledgedSecretInclusion: ack },
    });
  },

  setAcknowledgedSecretInclusion(v) {
    const current = get().exportConfig;
    set({ exportConfig: { ...current, acknowledgedSecretInclusion: v } });
  },

  async executeExport(projectSlug, includes) {
    const config = get().exportConfig;
    const generation = exportGeneration;
    set({ isExporting: true, error: null, lastExportSuccess: null });
    try {
      const result = await exportBundle({
        projectSlug,
        includes: includes ?? config.includes,
        secretsPolicy: config.secretsPolicy,
        acknowledgedSecretInclusion:
          config.secretsPolicy === 'included-explicit'
            ? config.acknowledgedSecretInclusion
            : undefined,
      });
      // Cancelled (or closed) while it ran — nothing is saved.
      if (generation !== exportGeneration) return;
      triggerBlobDownload(result.blob, result.filename);
      set({
        isExporting: false,
        lastExportSuccess: {
          filename: result.filename,
          hadPlaintextSecrets: config.secretsPolicy === 'included-explicit',
        },
      });
    } catch (err) {
      if (generation !== exportGeneration) return;
      set({ isExporting: false, error: extractErrorMessage(err) });
      throw err;
    }
  },

  clearExportSuccess() {
    set({ lastExportSuccess: null });
  },

  openImport() {
    importGeneration += 1;
    set({
      importDialogOpen: true,
      importStep: 'select',
      importPreviewResponse: null,
      importItemActions: {},
      importAcknowledged: false,
      lastImportSummary: null,
      error: null,
    });
  },

  async loadImportPreview(projectSlug, file) {
    const generation = ++importGeneration;
    set({ importStep: 'scanning', error: null });
    try {
      const response = await importPreview(projectSlug, file);
      if (generation !== importGeneration) return;
      // Reset the acknowledge flag every time a new bundle is scanned —
      // a previous bundle's acknowledgement cannot carry over (AC3.g).
      set({
        importStep: 'preview',
        importPreviewResponse: response,
        importItemActions: buildItemActionsFromPreview(response),
        importAcknowledged: false,
      });
    } catch (err) {
      if (generation !== importGeneration) return;
      set({ importStep: 'select', error: extractErrorMessage(err) });
      throw err;
    }
  },

  acknowledgeImport() {
    set({ importAcknowledged: true });
  },

  setItemAction(itemId, action) {
    const current = get().importItemActions;
    set({ importItemActions: { ...current, [itemId]: action } });
  },

  applyBulkAction(action) {
    const preview = get().importPreviewResponse;
    if (!preview) return;
    const next: Record<string, ImportItemAction> = {};
    for (const item of preview.preview.items) {
      const key = `${item.domain}:${item.identity}`;
      if (action === 'addOnly') {
        // "Add new only" — accept items that are new, leave existing alone.
        next[key] = item.status === 'new' ? 'overwrite' : 'skip';
      } else if (action === 'overwrite') {
        // `same` items are a no-op even when bulk-overwrite is selected; the
        // server would treat overwrite-on-equal-bytes as skip anyway.
        next[key] = item.status === 'same' ? 'skip' : 'overwrite';
      } else {
        next[key] = 'skip';
      }
    }
    set({ importItemActions: next });
  },

  async executeImport(projectSlug) {
    const preview = get().importPreviewResponse;
    if (!preview) return;
    set({ isImporting: true, importStep: 'applying', error: null });
    try {
      const summary = await importApply({
        projectSlug,
        bundleToken: preview.bundleToken,
        itemActions: get().importItemActions,
      });
      set({ isImporting: false, lastImportSummary: summary });
      reloadAppliedLists(projectSlug, summary);
    } catch (err) {
      // The server spends the bundle token on the apply request, so this preview
      // cannot be applied again — back to choosing the file, with the cause shown
      // there (RU-11.3 v2 #6).
      set({
        isImporting: false,
        importStep: 'select',
        importPreviewResponse: null,
        importItemActions: {},
        importAcknowledged: false,
        error: extractErrorMessage(err),
      });
      throw err;
    }
  },

  clearImportSummary() {
    set({ lastImportSummary: null });
  },

  close() {
    importGeneration += 1;
    exportGeneration += 1;
    set({
      exportDialogOpen: false,
      exportConfig: {
        ...DEFAULT_EXPORT_CONFIG,
        includes: [...DEFAULT_EXPORT_CONFIG.includes],
      },
      exportPluginDeps: [],
      isExporting: false,
      lastExportSuccess: null,
      importDialogOpen: false,
      importStep: 'select',
      importPreviewResponse: null,
      importItemActions: {},
      importAcknowledged: false,
      isImporting: false,
      lastImportSummary: null,
      error: null,
    });
  },
}));

// Exposed for tests so a fixture can reset state between cases without
// poking the dialog open/close machinery.
export const __testing__ = { DEFAULT_EXPORT_CONFIG, buildItemActionsFromPreview };
