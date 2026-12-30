/**
 * Methodology Status Controller tests
 * [Source: Story 43.2 - Task 6.2]
 *
 * Mock boundary (important): the controller carries a bare side-effect import of
 * bmadStatusService (which self-registers the 'bmad' provider on load). We must
 * NOT mock the whole service module — that would also disable the self-
 * registration. Instead we mock the DISPATCH boundary (buildMethodologyStatus) so
 * only the controller's HTTP mapping is exercised, decoupled from registration.
 * The provider mock still exports registerMethodologyStatusProvider because the
 * real bmadStatusService calls it at module load through the side-effect import.
 * (Real registration + dispatch + bmad delegation are covered by Tasks 6.1/6.3.)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Request, Response } from 'express';
import type { BmadStatusResponse, MethodologyStatusEnvelope } from '@hammoc/shared';

const { mockBuildMethodologyStatus } = vi.hoisted(() => ({
  mockBuildMethodologyStatus: vi.fn(),
}));
const { mockResolveMethodology } = vi.hoisted(() => ({
  mockResolveMethodology: vi.fn(),
}));
const { mockResolveOriginalPath, mockReadProjectSettings } = vi.hoisted(() => ({
  mockResolveOriginalPath: vi.fn(),
  mockReadProjectSettings: vi.fn(),
}));

vi.mock('../../services/methodologyStatusProvider', () => ({
  buildMethodologyStatus: mockBuildMethodologyStatus,
  // bmadStatusService self-registers at load via the controller's side-effect
  // import — provide a no-op so that load does not crash.
  registerMethodologyStatusProvider: vi.fn(),
}));

vi.mock('../../services/methodologyRegistry', () => ({
  resolveMethodology: mockResolveMethodology,
  // pathUtils reads the markers at load (reached through the GroveSpec upgrade offer, BS-52).
  getMethodologyMarkers: () => [],
}));

vi.mock('../../services/projectService', () => ({
  projectService: {
    resolveOriginalPath: mockResolveOriginalPath,
    readProjectSettings: mockReadProjectSettings,
  },
}));

import { methodologyStatusController } from '../methodologyStatusController';

const BMAD_STATUS: BmadStatusResponse = {
  config: { prdFile: 'docs/prd.md' },
  documents: {
    prd: { exists: true, path: 'docs/prd.md' },
    architecture: { exists: true, path: 'docs/architecture.md' },
    supplementary: [],
  },
  auxiliaryDocuments: [],
  epics: [],
};

describe('methodologyStatusController', () => {
  let mockReq: Partial<Request>;
  let mockRes: Partial<Response>;

  beforeEach(() => {
    mockReq = {
      params: { projectSlug: 'test-project' },
      t: vi.fn((key: string) => key),
      language: 'en',
    };
    mockRes = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    vi.clearAllMocks();
    mockResolveOriginalPath.mockResolvedValue('/real/path/to/project');
    mockReadProjectSettings.mockResolvedValue({});
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  // TC-MC-1: BMad project → 200 with the bmad envelope
  it('returns 200 with the bmad envelope on success', async () => {
    mockResolveMethodology.mockResolvedValue('bmad');
    const envelope: MethodologyStatusEnvelope<BmadStatusResponse> = {
      methodology: 'bmad',
      status: BMAD_STATUS,
    };
    mockBuildMethodologyStatus.mockResolvedValue(envelope);

    await methodologyStatusController.getMethodologyStatus(mockReq as Request, mockRes as Response);

    expect(mockBuildMethodologyStatus).toHaveBeenCalledWith('/real/path/to/project', 'bmad');
    expect(mockRes.json).toHaveBeenCalledWith(envelope);
    expect(mockRes.status).not.toHaveBeenCalled();
  });

  // TC-MC-2: no methodology marker → 200 { methodology: 'none', status: null }
  it('returns 200 { methodology: "none", status: null } when no methodology applies', async () => {
    mockResolveMethodology.mockResolvedValue('none');
    mockBuildMethodologyStatus.mockResolvedValue({ methodology: 'none', status: null });

    await methodologyStatusController.getMethodologyStatus(mockReq as Request, mockRes as Response);

    expect(mockRes.json).toHaveBeenCalledWith({ methodology: 'none', status: null });
    expect(mockRes.status).not.toHaveBeenCalled();
  });

  // TC-MC-3: missing projectSlug → 400
  it('returns 400 when projectSlug is missing', async () => {
    mockReq.params = {};

    await methodologyStatusController.getMethodologyStatus(mockReq as Request, mockRes as Response);

    expect(mockRes.status).toHaveBeenCalledWith(400);
    expect(mockRes.json).toHaveBeenCalledWith({
      error: { code: 'INVALID_REQUEST', message: 'project.validation.slugRequired' },
    });
  });

  // TC-MC-4: project not found → 404
  it('returns 404 when the project cannot be resolved', async () => {
    const err = new Error('project.error.notFound');
    (err as NodeJS.ErrnoException).code = 'PROJECT_NOT_FOUND';
    mockResolveOriginalPath.mockRejectedValue(err);

    await methodologyStatusController.getMethodologyStatus(mockReq as Request, mockRes as Response);

    expect(mockRes.status).toHaveBeenCalledWith(404);
    expect(mockRes.json).toHaveBeenCalledWith({
      error: { code: 'PROJECT_NOT_FOUND', message: 'project.error.notFound' },
    });
  });

  // TC-MC-5: provider throws CONFIG_PARSE_ERROR → 500 error envelope
  it('returns 500 when the provider throws CONFIG_PARSE_ERROR', async () => {
    mockResolveMethodology.mockResolvedValue('bmad');
    const err = new Error('parse');
    (err as NodeJS.ErrnoException).code = 'CONFIG_PARSE_ERROR';
    mockBuildMethodologyStatus.mockRejectedValue(err);

    await methodologyStatusController.getMethodologyStatus(mockReq as Request, mockRes as Response);

    expect(mockRes.status).toHaveBeenCalledWith(500);
    expect(mockRes.json).toHaveBeenCalledWith({
      error: { code: 'CONFIG_PARSE_ERROR', message: 'bmadStatus.error.configParseError' },
    });
  });

  // TC-MC-6: provider throws NOT_BMAD_PROJECT → 404 (mirror of bmad controller mapping)
  it('returns 404 when the provider throws NOT_BMAD_PROJECT', async () => {
    mockResolveMethodology.mockResolvedValue('bmad');
    const err = new Error('not bmad');
    (err as NodeJS.ErrnoException).code = 'NOT_BMAD_PROJECT';
    mockBuildMethodologyStatus.mockRejectedValue(err);

    await methodologyStatusController.getMethodologyStatus(mockReq as Request, mockRes as Response);

    expect(mockRes.status).toHaveBeenCalledWith(404);
    expect(mockRes.json).toHaveBeenCalledWith({
      error: { code: 'NOT_BMAD_PROJECT', message: 'bmadStatus.error.notBmadProject' },
    });
  });

  // TC-MC-7: unexpected error → 500 SCAN_ERROR
  it('returns 500 SCAN_ERROR on an unexpected error', async () => {
    mockResolveMethodology.mockResolvedValue('bmad');
    mockBuildMethodologyStatus.mockRejectedValue(new Error('Unexpected'));

    await methodologyStatusController.getMethodologyStatus(mockReq as Request, mockRes as Response);

    expect(mockRes.status).toHaveBeenCalledWith(500);
    expect(mockRes.json).toHaveBeenCalledWith({
      error: { code: 'SCAN_ERROR', message: 'bmadStatus.error.scanError' },
    });
  });
});
