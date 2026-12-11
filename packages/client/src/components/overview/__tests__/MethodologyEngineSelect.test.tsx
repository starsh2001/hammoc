// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  MethodologyEngineSelect,
  useMethodologyEngineChoice,
} from '../MethodologyEngineSelect';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && Object.keys(opts).length > 0 ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));

// Availability seams — per-test mutable, defaults to "both available, settled".
const cliState = { isAvailable: true, isLoading: false };
const codexState = {
  codexStatus: { cliInstalled: true, authenticated: true } as {
    cliInstalled: boolean;
    authenticated: boolean;
  } | null,
  isLoading: false,
};
vi.mock('../../../hooks/useCliStatus', () => ({
  useCliStatus: () => cliState,
}));
vi.mock('../../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => codexState,
}));

/** The hook and the control render as one unit in production — test them as one. */
function Harness({ projectSlug = 'proj-a', onEngine }: { projectSlug?: string; onEngine?: (e: string | undefined) => void }) {
  const state = useMethodologyEngineChoice(projectSlug);
  onEngine?.(state.engine);
  return <MethodologyEngineSelect state={state} />;
}

describe('MethodologyEngineSelect', () => {
  beforeEach(() => {
    localStorage.clear();
    cliState.isAvailable = true;
    cliState.isLoading = false;
    codexState.codexStatus = { cliInstalled: true, authenticated: true };
    codexState.isLoading = false;
  });

  it('defaults to the chain option and dispatches with NO engine override', () => {
    let engine: string | undefined = 'sentinel';
    render(<Harness onEngine={(e) => (engine = e)} />);

    expect(screen.getByTestId('methodology-engine-default')).toHaveAttribute('aria-checked', 'true');
    expect(engine).toBeUndefined();
  });

  it('an explicit pick becomes the dispatch engine and persists per project (device-local)', () => {
    let engine: string | undefined;
    render(<Harness onEngine={(e) => (engine = e)} />);

    fireEvent.click(screen.getByTestId('methodology-engine-codex'));

    expect(screen.getByTestId('methodology-engine-codex')).toHaveAttribute('aria-checked', 'true');
    expect(engine).toBe('codex');
    expect(localStorage.getItem('hammoc.methodology-engine.proj-a')).toBe('codex');
    // Another project is untouched — the key is per-project.
    expect(localStorage.getItem('hammoc.methodology-engine.proj-b')).toBeNull();
  });

  it('every hook instance for the project follows a pick made in one of them (Story BS-33)', () => {
    let otherEngine: string | undefined;
    function Other() {
      otherEngine = useMethodologyEngineChoice('proj-a').engine;
      return null;
    }
    render(<><Other /><Harness /></>);
    expect(otherEngine).toBeUndefined();

    fireEvent.click(screen.getByTestId('methodology-engine-codex'));

    expect(otherEngine).toBe('codex');
  });

  it('restores the stored pick on mount, and Default clears the stored key', () => {
    localStorage.setItem('hammoc.methodology-engine.proj-a', 'claude');
    let engine: string | undefined;
    render(<Harness onEngine={(e) => (engine = e)} />);

    expect(screen.getByTestId('methodology-engine-claude')).toHaveAttribute('aria-checked', 'true');
    expect(engine).toBe('claude');

    fireEvent.click(screen.getByTestId('methodology-engine-default'));
    expect(localStorage.getItem('hammoc.methodology-engine.proj-a')).toBeNull();
    expect(engine).toBeUndefined();
  });

  it('disables an unavailable engine option (selection-point block, no select-then-fail)', () => {
    codexState.codexStatus = { cliInstalled: true, authenticated: false };
    render(<Harness />);

    expect(screen.getByTestId('methodology-engine-codex')).toBeDisabled();
    expect(screen.getByTestId('methodology-engine-claude')).not.toBeDisabled();
  });

  it('degrades a stored pick whose engine became unavailable: dispatch falls to Default with a visible notice', () => {
    localStorage.setItem('hammoc.methodology-engine.proj-a', 'codex');
    codexState.codexStatus = { cliInstalled: false, authenticated: false };
    let engine: string | undefined = 'sentinel';
    render(<Harness onEngine={(e) => (engine = e)} />);

    // The control still shows the stored pick (the user's intent is not rewritten)…
    expect(screen.getByTestId('methodology-engine-codex')).toHaveAttribute('aria-checked', 'true');
    // …but dispatch degrades to the chain, and the degradation is stated, not silent.
    expect(engine).toBeUndefined();
    expect(screen.getByTestId('methodology-engine-degraded')).toHaveTextContent(
      'methodologyEngine.storedUnavailable:{"engine":"Codex"}',
    );
  });

  it('treats a still-loading probe as available — no flicker-disable before the first answer', () => {
    localStorage.setItem('hammoc.methodology-engine.proj-a', 'codex');
    codexState.codexStatus = null;
    codexState.isLoading = true;
    let engine: string | undefined;
    render(<Harness onEngine={(e) => (engine = e)} />);

    expect(screen.getByTestId('methodology-engine-codex')).not.toBeDisabled();
    expect(screen.queryByTestId('methodology-engine-degraded')).not.toBeInTheDocument();
    expect(engine).toBe('codex');
  });
});
