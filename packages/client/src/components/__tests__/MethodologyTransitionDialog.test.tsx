/**
 * MethodologyTransitionDialog tests (Epic 43, Story 43.5).
 *
 * Covers the picker's checkbox polarity (☑ keep / ☐ archive), the archivePaths
 * payload handed to onConfirm, and the restore-vs-install hint. These are pure
 * UI-rendering assertions driven by a mocked preview — not a live methodology
 * transition (bmad is the only real bundle; a second bundle here just exercises
 * the dialog's target-selector + install/restore branches).
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MethodologyTransitionDialog } from '../MethodologyTransitionDialog';
import type { MethodologyTransitionPreview } from '@hammoc/shared';

vi.mock('../../services/api/projects', () => ({
  projectsApi: {
    methodologyTransitionPreview: vi.fn(),
  },
}));

import { projectsApi } from '../../services/api/projects';

const mockedPreview = vi.mocked(projectsApi.methodologyTransitionPreview);

const bmadNonePreview: MethodologyTransitionPreview = {
  activeMethodology: 'bmad',
  targetMethodology: 'none',
  entries: [
    { relativePath: '.bmad-core', isDirectory: true, methodologyOwned: true, defaultAction: 'archive' },
    { relativePath: 'docs', isDirectory: true, methodologyOwned: false, defaultAction: 'keep' },
  ],
  targetInArchive: false,
};

describe('MethodologyTransitionDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** The picker is COLLAPSED by default — expand it through the customize toggle. */
  async function openPicker() {
    fireEvent.click(await screen.findByTestId('transition-customize-toggle'));
    await screen.findByTestId('transition-entry-list');
  }

  it('renders the picker with checkbox polarity (owned = archive/unchecked, shared = keep/checked)', async () => {
    mockedPreview.mockResolvedValue(bmadNonePreview);

    render(
      <MethodologyTransitionDialog
        isOpen
        projectSlug="abc123"
        activeMethodology="bmad"
        bundles={[{ methodology: 'bmad', versions: ['4.44.3'] }]}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    await openPicker();

    // Owned marker defaults to archive (unchecked); shared docs default to keep (checked).
    expect(screen.getByTestId('transition-entry-.bmad-core')).toHaveAttribute('data-action', 'archive');
    expect(screen.getByTestId('transition-entry-docs')).toHaveAttribute('data-action', 'keep');
    expect((screen.getByLabelText('.bmad-core') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText('docs') as HTMLInputElement).checked).toBe(true);
  });

  it('submits the default archive set STRAIGHT from the auto summary (no picker interaction needed)', async () => {
    mockedPreview.mockResolvedValue(bmadNonePreview);
    const onConfirm = vi.fn();

    render(
      <MethodologyTransitionDialog
        isOpen
        projectSlug="abc123"
        activeMethodology="bmad"
        bundles={[{ methodology: 'bmad', versions: ['4.44.3'] }]}
        onClose={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    // The owner-ask default: summary face, submit, done — never a checkbox audit.
    await screen.findByTestId('transition-auto-summary');
    fireEvent.click(screen.getByTestId('transition-submit'));

    // Only .bmad-core is unchecked (archive) by default.
    expect(onConfirm).toHaveBeenCalledWith('none', ['.bmad-core'], undefined);
  });

  it('re-fetches the preview when the active methodology changes while open and the first target stays (RU-04.2.2 v2 #7)', async () => {
    mockedPreview.mockResolvedValue({ ...bmadNonePreview, activeMethodology: 'grovespec', targetMethodology: 'bmad' });
    const bundles = [
      { methodology: 'bmad' as const, versions: ['4.44.3'] },
      { methodology: 'grovespec' as const, versions: ['0.19.0'] },
      { methodology: 'weavedoc' as const, versions: ['0.7.9'] },
    ];
    const props = { projectSlug: 'abc123', bundles, onClose: vi.fn(), onConfirm: vi.fn() };

    const { rerender } = render(<MethodologyTransitionDialog isOpen activeMethodology="grovespec" {...props} />);
    await screen.findByTestId('transition-auto-summary');
    expect(mockedPreview).toHaveBeenCalledTimes(1);

    // Another device switched the project to WeaveDoc; the first target is still BMad.
    rerender(<MethodologyTransitionDialog isOpen activeMethodology="weavedoc" {...props} />);

    await waitFor(() => expect(mockedPreview).toHaveBeenCalledTimes(2));
    expect(mockedPreview).toHaveBeenLastCalledWith('abc123', 'bmad');
    await screen.findByTestId('transition-auto-summary');
    expect(screen.getByTestId('transition-submit')).not.toBeDisabled();
  });

  it('re-checking an owned entry removes it from the archive payload (polarity toggle)', async () => {
    mockedPreview.mockResolvedValue(bmadNonePreview);
    const onConfirm = vi.fn();

    render(
      <MethodologyTransitionDialog
        isOpen
        projectSlug="abc123"
        activeMethodology="bmad"
        bundles={[{ methodology: 'bmad', versions: ['4.44.3'] }]}
        onClose={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    await openPicker();
    // Check .bmad-core = keep it → archive payload becomes empty.
    fireEvent.click(screen.getByLabelText('.bmad-core'));
    fireEvent.click(screen.getByTestId('transition-submit'));

    expect(onConfirm).toHaveBeenCalledWith('none', [], undefined);
  });

  it('shows the restore hint when the target is already archived', async () => {
    mockedPreview.mockResolvedValue({
      activeMethodology: 'bmad',
      targetMethodology: 'grovespec',
      entries: [
        { relativePath: '.bmad-core', isDirectory: true, methodologyOwned: true, defaultAction: 'archive' },
      ],
      targetInArchive: true,
    });

    render(
      <MethodologyTransitionDialog
        isOpen
        projectSlug="abc123"
        activeMethodology="bmad"
        bundles={[{ methodology: 'grovespec', versions: ['1.0.0'] }]}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    const hint = await screen.findByTestId('transition-target-hint');
    expect(hint.textContent).toContain('복원'); // ko: 이전에 보관된 파일이 복원됩니다.
    // Restore path installs nothing → no version select.
    expect(screen.queryByLabelText('버전')).not.toBeInTheDocument();
  });

  it('shows the install hint + version select when the target is not archived', async () => {
    mockedPreview.mockResolvedValue({
      activeMethodology: 'bmad',
      targetMethodology: 'grovespec',
      entries: [
        { relativePath: '.bmad-core', isDirectory: true, methodologyOwned: true, defaultAction: 'archive' },
      ],
      targetInArchive: false,
    });

    render(
      <MethodologyTransitionDialog
        isOpen
        projectSlug="abc123"
        activeMethodology="bmad"
        bundles={[{ methodology: 'grovespec', versions: ['1.0.0'] }]}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    const hint = await screen.findByTestId('transition-target-hint');
    expect(hint.textContent).toContain('설치'); // ko: 새로 설치됩니다.
    // Fresh install exposes a version select defaulted to the latest.
    await waitFor(() =>
      expect((screen.getByLabelText('버전') as HTMLSelectElement).value).toBe('1.0.0'),
    );
  });

  it('re-seeds the fresh-install version on REOPEN (no blank select when options ref is unchanged)', async () => {
    // Reopen with the same target/bundles: the versionOptions memo returns the
    // SAME reference, so the reconcile effect never re-fires — the open reset
    // must therefore seed the version itself instead of blanking it to ''.
    mockedPreview.mockResolvedValue({
      activeMethodology: 'none',
      targetMethodology: 'bmad',
      entries: [
        { relativePath: 'docs', isDirectory: true, methodologyOwned: false, defaultAction: 'keep' },
      ],
      targetInArchive: false,
    });
    const bundles = [{ methodology: 'bmad' as const, versions: ['4.44.3'] }];
    const props = {
      projectSlug: 'abc123',
      activeMethodology: 'none' as const,
      bundles,
      onClose: vi.fn(),
      onConfirm: vi.fn(),
    };

    const { rerender } = render(<MethodologyTransitionDialog isOpen {...props} />);
    await waitFor(() =>
      expect((screen.getByLabelText('버전') as HTMLSelectElement).value).toBe('4.44.3'),
    );

    rerender(<MethodologyTransitionDialog isOpen={false} {...props} />);
    rerender(<MethodologyTransitionDialog isOpen {...props} />);

    await screen.findByTestId('transition-target-hint');
    expect((screen.getByLabelText('버전') as HTMLSelectElement).value).toBe('4.44.3');
  });

  it('shows a retry button on preview failure that re-fires the SAME target (no dead-end)', async () => {
    // With a single target option, re-selecting it is a state no-op that never
    // re-runs the effect — the retry button is the only recovery path.
    mockedPreview.mockRejectedValueOnce(new Error('network down'));
    mockedPreview.mockResolvedValueOnce(bmadNonePreview);

    render(
      <MethodologyTransitionDialog
        isOpen
        projectSlug="abc123"
        activeMethodology="bmad"
        bundles={[{ methodology: 'bmad', versions: ['4.44.3'] }]}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    await screen.findByTestId('transition-preview-retry');
    expect(screen.getByRole('alert')).toHaveTextContent('network down');

    fireEvent.click(screen.getByTestId('transition-preview-retry'));

    await screen.findByTestId('transition-auto-summary');
    expect(mockedPreview).toHaveBeenCalledTimes(2);
    expect(mockedPreview).toHaveBeenLastCalledWith('abc123', 'none');
  });

  it('never fires the invalid none→none preview on first open of a none-active project', async () => {
    // On the open commit the preview effect still closes over the pre-reset
    // target ('none'); it must wait for the committed target instead of hitting
    // the server with a guaranteed-400 none→none request.
    mockedPreview.mockResolvedValue({
      activeMethodology: 'none',
      targetMethodology: 'bmad',
      entries: [
        { relativePath: 'docs', isDirectory: true, methodologyOwned: false, defaultAction: 'keep' },
      ],
      targetInArchive: true,
    });

    render(
      <MethodologyTransitionDialog
        isOpen
        projectSlug="abc123"
        activeMethodology="none"
        bundles={[{ methodology: 'bmad', versions: ['4.44.3'] }]}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    await screen.findByTestId('transition-target-hint');
    const targets = mockedPreview.mock.calls.map(([, target]) => target);
    expect(targets).toEqual(['bmad']); // exactly one fetch, never 'none'
  });

  it('closes on Escape', async () => {
    mockedPreview.mockResolvedValue(bmadNonePreview);
    const onClose = vi.fn();

    render(
      <MethodologyTransitionDialog
        isOpen
        projectSlug="abc123"
        activeMethodology="bmad"
        bundles={[{ methodology: 'bmad', versions: ['4.44.3'] }]}
        onClose={onClose}
        onConfirm={vi.fn()}
      />,
    );

    await screen.findByTestId('transition-auto-summary');
    fireEvent.keyDown(screen.getByTestId('methodology-transition-dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('renders nothing when closed', () => {
    mockedPreview.mockResolvedValue(bmadNonePreview);
    render(
      <MethodologyTransitionDialog
        isOpen={false}
        projectSlug="abc123"
        activeMethodology="bmad"
        bundles={[{ methodology: 'bmad', versions: ['4.44.3'] }]}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('methodology-transition-dialog')).not.toBeInTheDocument();
    expect(mockedPreview).not.toHaveBeenCalled();
  });

  it('none-active project (restore return leg): None target excluded, picker hidden, empty archivePaths', async () => {
    // The return leg of the round trip: a none project switching back to an
    // archived methodology. Nothing is owned by 'none', so the archive picker is
    // hidden (unchecking would be a silent no-op) and None is not a valid target.
    mockedPreview.mockResolvedValue({
      activeMethodology: 'none',
      targetMethodology: 'bmad',
      entries: [
        { relativePath: 'docs', isDirectory: true, methodologyOwned: false, defaultAction: 'keep' },
      ],
      targetInArchive: true,
    });
    const onConfirm = vi.fn();

    render(
      <MethodologyTransitionDialog
        isOpen
        projectSlug="abc123"
        activeMethodology="none"
        bundles={[{ methodology: 'bmad', versions: ['4.44.3'] }]}
        onClose={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    // Target select offers bmad but NOT the translated None option.
    const targetSelect = (await screen.findByLabelText('전환 대상')) as HTMLSelectElement;
    const optionValues = Array.from(targetSelect.options).map((o) => o.value);
    expect(optionValues).toEqual(['bmad']);

    // Restore hint shown; the whole archive-plan block hidden (nothing to
    // archive from none) — no summary, no customize toggle, no picker.
    const hint = await screen.findByTestId('transition-target-hint');
    expect(hint.textContent).toContain('복원');
    expect(screen.queryByTestId('transition-auto-summary')).not.toBeInTheDocument();
    expect(screen.queryByTestId('transition-customize-toggle')).not.toBeInTheDocument();
    expect(screen.queryByTestId('transition-entry-list')).not.toBeInTheDocument();
    expect(screen.queryByTestId('transition-confirm-message')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('transition-submit'));
    expect(onConfirm).toHaveBeenCalledWith('bmad', [], undefined);
  });

  it('forwards the SELECTED version to onConfirm on a fresh install (not always undefined)', async () => {
    // The version select state → onConfirm wiring was previously unpinned: a
    // regression to always-undefined silently installs the server-side latest
    // even when the user explicitly picked an older bundle.
    mockedPreview.mockResolvedValue({
      activeMethodology: 'bmad',
      targetMethodology: 'grovespec',
      entries: [
        { relativePath: '.bmad-core', isDirectory: true, methodologyOwned: true, defaultAction: 'archive' },
      ],
      targetInArchive: false,
    });
    const onConfirm = vi.fn();

    render(
      <MethodologyTransitionDialog
        isOpen
        projectSlug="abc123"
        activeMethodology="bmad"
        bundles={[{ methodology: 'grovespec', versions: ['1.0.0', '0.9.0'] }]}
        onClose={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    await screen.findByTestId('transition-target-hint');
    // Default = latest, forwarded as-is.
    fireEvent.click(screen.getByTestId('transition-submit'));
    expect(onConfirm).toHaveBeenLastCalledWith('grovespec', ['.bmad-core'], '1.0.0');

    // An explicit older pick must be forwarded too.
    fireEvent.change(screen.getByLabelText('버전'), { target: { value: '0.9.0' } });
    fireEvent.click(screen.getByTestId('transition-submit'));
    expect(onConfirm).toHaveBeenLastCalledWith('grovespec', ['.bmad-core'], '0.9.0');
  });

  it('archiving an ANCESTOR forces its listed descendant along — label, payload and count agree', async () => {
    // The server moves ancestor-first and the subtree goes along; a "Keep" label
    // on a child under an archived parent would promise an outcome the backend
    // cannot honor.
    mockedPreview.mockResolvedValue({
      activeMethodology: 'bmad',
      targetMethodology: 'none',
      entries: [
        { relativePath: '.claude', isDirectory: true, methodologyOwned: false, defaultAction: 'keep' },
        { relativePath: '.claude/commands/BMad', isDirectory: true, methodologyOwned: true, defaultAction: 'archive' },
        { relativePath: 'docs', isDirectory: true, methodologyOwned: false, defaultAction: 'keep' },
      ],
      targetInArchive: false,
    });
    const onConfirm = vi.fn();

    render(
      <MethodologyTransitionDialog
        isOpen
        projectSlug="abc123"
        activeMethodology="bmad"
        bundles={[{ methodology: 'bmad', versions: ['4.44.3'] }]}
        onClose={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    await openPicker();
    // User keeps the nested BMad commands…
    fireEvent.click(screen.getByLabelText('.claude/commands/BMad'));
    expect(screen.getByTestId('transition-entry-.claude/commands/BMad')).toHaveAttribute(
      'data-action',
      'keep',
    );
    // …then archives the whole `.claude` ancestor: the child is carried along.
    fireEvent.click(screen.getByLabelText('.claude'));
    const childRow = screen.getByTestId('transition-entry-.claude/commands/BMad');
    expect(childRow).toHaveAttribute('data-action', 'archive');
    expect((screen.getByLabelText('.claude/commands/BMad') as HTMLInputElement).disabled).toBe(true);
    // The confirm count includes the forced child (2 moves, not 1).
    expect(screen.getByTestId('transition-confirm-message').textContent).toContain('2');

    fireEvent.click(screen.getByTestId('transition-submit'));
    expect(onConfirm).toHaveBeenLastCalledWith(
      'none',
      ['.claude', '.claude/commands/BMad'],
      undefined,
    );

    // Un-archiving the ancestor releases the child back to its own (kept) state.
    fireEvent.click(screen.getByLabelText('.claude'));
    expect(screen.getByTestId('transition-entry-.claude/commands/BMad')).toHaveAttribute(
      'data-action',
      'keep',
    );
    expect((screen.getByLabelText('.claude/commands/BMad') as HTMLInputElement).disabled).toBe(false);
  });

  // ── Auto-tidy default face (owner ask, 2026-09-08) ─────────────────────────

  it('opens on the auto summary — archive count + paths stated, NO checkbox list', async () => {
    mockedPreview.mockResolvedValue(bmadNonePreview);

    render(
      <MethodologyTransitionDialog
        isOpen
        projectSlug="abc123"
        activeMethodology="bmad"
        bundles={[{ methodology: 'bmad', versions: ['4.44.3'] }]}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    const summary = await screen.findByTestId('transition-auto-summary');
    // States what moves (count + the actual path), never a bare "trust me".
    expect(summary.textContent).toContain('1');
    expect(summary.textContent).toContain('.bmad-core');
    // The audit surface stays collapsed until asked for.
    expect(screen.queryByTestId('transition-entry-list')).not.toBeInTheDocument();
    expect(screen.getByTestId('transition-customize-toggle')).toBeInTheDocument();
  });

  it('customize toggle expands the picker and collapses back to the summary', async () => {
    mockedPreview.mockResolvedValue(bmadNonePreview);

    render(
      <MethodologyTransitionDialog
        isOpen
        projectSlug="abc123"
        activeMethodology="bmad"
        bundles={[{ methodology: 'bmad', versions: ['4.44.3'] }]}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    await openPicker();
    expect(screen.queryByTestId('transition-auto-summary')).not.toBeInTheDocument();

    // Collapse: the same toggle testid now reads "collapse" and restores the summary.
    fireEvent.click(screen.getByTestId('transition-customize-toggle'));
    await screen.findByTestId('transition-auto-summary');
    expect(screen.queryByTestId('transition-entry-list')).not.toBeInTheDocument();
  });

  it('a customized-then-collapsed state keeps the summary HONEST (current set, not the default)', async () => {
    mockedPreview.mockResolvedValue(bmadNonePreview);
    const onConfirm = vi.fn();

    render(
      <MethodologyTransitionDialog
        isOpen
        projectSlug="abc123"
        activeMethodology="bmad"
        bundles={[{ methodology: 'bmad', versions: ['4.44.3'] }]}
        onClose={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    await openPicker();
    // Keep .bmad-core (archive set empties), then collapse the picker.
    fireEvent.click(screen.getByLabelText('.bmad-core'));
    fireEvent.click(screen.getByTestId('transition-customize-toggle'));

    // The summary reflects the CUSTOMIZED plan — nothing to archive — and the
    // submit ships exactly that, so collapsing can never hide the real payload.
    const summary = await screen.findByTestId('transition-auto-summary');
    expect(summary.textContent).toContain('아카이브로 옮길 파일이 없습니다');
    fireEvent.click(screen.getByTestId('transition-submit'));
    expect(onConfirm).toHaveBeenCalledWith('none', [], undefined);
  });
});
