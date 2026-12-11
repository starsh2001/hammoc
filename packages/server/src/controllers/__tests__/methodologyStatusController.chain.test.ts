/**
 * Story 42.5 (Task 2 · SEAM-002): methodology-status chain integration test.
 *
 * Unlike methodologyStatusController.test.ts — which mocks the DISPATCH boundary
 * (buildMethodologyStatus) to verify the controller's HTTP mapping in isolation —
 * this file exercises the REAL chain end to end:
 *   controller side-effect imports self-register the bmad AND grovespec providers
 *   → resolveMethodology detects the methodology from real on-disk markers
 *   → buildMethodologyStatus dispatches to the real registered provider
 *   → each real service parses a real mkdtemp fixture into its typed envelope.
 *
 * The ONLY mock is projectService (slug → temp-path resolution) — the same seam the
 * sibling test mocks. Provider registry, dispatch, methodology detection, and both
 * parser services all run real. This locks the provider self-registration + dispatch
 * + parse path that no other test covers: if a provider's side-effect import
 * regresses (e.g. an import is dropped), the sibling test stays green while runtime
 * silently returns `{ status: null }` — this test goes red.
 *
 * Thin by design: envelope discrimination + a couple of typed-field spot-checks per
 * methodology. Deep parser correctness is each service's own test's job
 * (bmadStatusService.test.ts, grovespecStatusService.test.ts).
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { Request, Response } from 'express';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import yaml from 'js-yaml';
import type {
  BmadStatusResponse,
  GrovespecStatusResponse,
  MethodologyStatusEnvelope,
} from '@hammoc/shared';

const { mockResolveOriginalPath, mockReadProjectSettings } = vi.hoisted(() => ({
  mockResolveOriginalPath: vi.fn(),
  mockReadProjectSettings: vi.fn(),
}));

// The ONLY mock: projectService path resolution (same seam as the sibling test).
// Everything downstream — methodologyRegistry.resolveMethodology, the provider
// registry + buildMethodologyStatus dispatch, and both parser services — runs real,
// driven by the real mkdtemp fixtures created in beforeAll.
vi.mock('../../services/projectService', () => ({
  projectService: {
    resolveOriginalPath: mockResolveOriginalPath,
    readProjectSettings: mockReadProjectSettings,
  },
}));

// Importing the controller triggers its bare side-effect imports of bmadStatusService
// and grovespecStatusService, which self-register their providers on the real
// module-level registry. That registration is precisely what this test guards.
import { methodologyStatusController } from '../methodologyStatusController';

// ---- fixture helpers (local copies of the grovespecStatusService.test.ts pattern,
// duplicated rather than imported to keep the tests decoupled) ----
async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf-8');
  }
}

/** Build a tasks/TASK-N.md file: YAML frontmatter + a minimal body. */
function taskFile(fields: Record<string, unknown>): string {
  return `---\n${yaml.dump(fields)}---\n\n## Overview\nfixture\n`;
}

function makeReq(projectSlug: string | undefined): Partial<Request> {
  return {
    params: projectSlug ? { projectSlug } : {},
    t: vi.fn((key: string) => key),
    language: 'en',
  };
}

function makeRes(): Partial<Response> {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
}

function jsonArg(res: Partial<Response>): unknown {
  return (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
}

let bmadRoot: string;
let grovespecRoot: string;
let noneRoot: string;

beforeAll(async () => {
  bmadRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'methodology-chain-bmad-'));
  grovespecRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'methodology-chain-grovespec-'));
  noneRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'methodology-chain-none-'));

  // (a) bmad fixture: .bmad-core/core-config.yaml (a few prd/architecture keys) plus a
  // real prd.md so documents.prd resolves to exists: true through the real parser.
  await writeFiles(bmadRoot, {
    '.bmad-core/core-config.yaml': [
      'prd:',
      '  prdFile: docs/prd.md',
      'architecture:',
      '  architectureFile: docs/architecture.md',
      '',
    ].join('\n'),
    'docs/prd.md': '# PRD\n',
  });

  // (b) grovespec fixture: .grovespec/config.yaml + docs/tree.md + docs/tasks/TASK-N.md
  // frontmatter (contract-default paths apply — no custom paths needed).
  await writeFiles(grovespecRoot, {
    '.grovespec/config.yaml': ['version: 1', 'language: en', ''].join('\n'),
    'docs/tree.md': ['- TASK-1', '  - TASK-2', ''].join('\n'),
    'docs/tasks/TASK-1.md': taskFile({
      id: 'TASK-1',
      name: 'Root shell',
      role: 'skeleton',
      status: 'done',
      blocked_by: [],
    }),
    'docs/tasks/TASK-2.md': taskFile({
      id: 'TASK-2',
      name: 'Parser',
      role: 'feature',
      status: 'draft',
      blocked_by: [],
    }),
  });

  // (c) noneRoot: intentionally left empty — no methodology marker directory.
});

afterAll(async () => {
  await Promise.all([
    fs.rm(bmadRoot, { recursive: true, force: true }),
    fs.rm(grovespecRoot, { recursive: true, force: true }),
    fs.rm(noneRoot, { recursive: true, force: true }),
  ]);
});

beforeEach(() => {
  vi.clearAllMocks();
  // No methodologyOverride → resolveMethodology falls through to on-disk detection.
  mockReadProjectSettings.mockResolvedValue({});
});

describe('methodology-status chain (real registry + dispatch + parsers)', () => {
  it('bmad project → { methodology: "bmad", status: <BmadStatusResponse> }', async () => {
    mockResolveOriginalPath.mockResolvedValue(bmadRoot);
    const req = makeReq('bmad-proj');
    const res = makeRes();

    await methodologyStatusController.getMethodologyStatus(req as Request, res as Response);

    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledTimes(1);
    const envelope = jsonArg(res) as MethodologyStatusEnvelope<BmadStatusResponse>;
    expect(envelope.methodology).toBe('bmad');
    expect(envelope.status).not.toBeNull();
    // Thin typed-field spot-check of the real BmadStatusResponse shape.
    expect(envelope.status?.documents.prd.path).toBe('docs/prd.md');
    expect(envelope.status?.documents.prd.exists).toBe(true);
    expect(envelope.status?.config.prdFile).toBe('docs/prd.md');
    expect(Array.isArray(envelope.status?.epics)).toBe(true);
  });

  it('grovespec project → { methodology: "grovespec", status: <GrovespecStatusResponse> }', async () => {
    mockResolveOriginalPath.mockResolvedValue(grovespecRoot);
    const req = makeReq('grovespec-proj');
    const res = makeRes();

    await methodologyStatusController.getMethodologyStatus(req as Request, res as Response);

    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledTimes(1);
    const envelope = jsonArg(res) as MethodologyStatusEnvelope<GrovespecStatusResponse>;
    expect(envelope.methodology).toBe('grovespec');
    expect(envelope.status).not.toBeNull();
    // Thin typed-field spot-check: tree root id + derived rollups through the real parser.
    expect(Array.isArray(envelope.status?.tree)).toBe(true);
    expect(envelope.status?.tree[0]?.id).toBe('TASK-1');
    expect(envelope.status?.derived).toBeDefined();
  });

  it('no methodology marker → { methodology: "none", status: null }', async () => {
    mockResolveOriginalPath.mockResolvedValue(noneRoot);
    const req = makeReq('plain-proj');
    const res = makeRes();

    await methodologyStatusController.getMethodologyStatus(req as Request, res as Response);

    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledWith({ methodology: 'none', status: null });
  });
});
