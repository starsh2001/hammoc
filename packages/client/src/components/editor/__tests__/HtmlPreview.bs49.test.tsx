/**
 * HtmlPreview — Story BS-49: the preview's security limits can be loosened after a warning,
 * only with the security-override switch on; a blocked read the page reports is offered.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, screen, fireEvent, cleanup } from '@testing-library/react';
import { HtmlPreview } from '../HtmlPreview';
import { useFileStore } from '../../../stores/fileStore';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { fileSystemApi } from '../../../services/api/fileSystem';

const submitted: Array<Record<string, string>> = [];
let submitSpy: ReturnType<typeof vi.spyOn>;

function setOverride(on: boolean) {
  usePreferencesStore.setState((s) => ({ preferences: { ...s.preferences, securityOverrideEnabled: on ? true : false } }));
}

const iframe = () => document.querySelector('iframe')!;

beforeEach(() => {
  submitted.length = 0;
  submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (this: HTMLFormElement) {
    submitted.push(Object.fromEntries(new FormData(this).entries()) as Record<string, string>);
  });
  useFileStore.setState({ openFile: { projectSlug: 'demo', path: 'site/index.html' } });
  setOverride(false);
});

afterEach(() => {
  cleanup();
  submitSpy.mockRestore();
  useFileStore.setState({ openFile: null });
  setOverride(false);
});

describe('HtmlPreview security limits (BS-49)', () => {
  it('with the switch off: no bar, standard sandbox, standard access', () => {
    render(<HtmlPreview content="<p>x</p>" />);
    expect(screen.queryByTestId('html-preview-access-bar')).toBeNull();
    expect(iframe().getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(submitted.at(-1)?.access).toBe('standard');
  });

  it('with the switch on: a blocked read the page reports shows in the bar and is offered', () => {
    setOverride(true);
    render(<HtmlPreview content="<p>x</p>" />);
    expect(screen.getByTestId('html-preview-access-bar')).toBeTruthy();
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { hammocPreviewBlocked: 'data', url: 'data.json' },
        source: iframe().contentWindow,
      }));
    });
    expect(screen.getByTestId('html-preview-access-bar').textContent).toMatch(/data|데이터|폴더|folder/i);
    fireEvent.click(screen.getByTestId('html-preview-access-button'));
    // The dialog opens on the level in effect — never one the page's own report picked (QA UX-001).
    const levels = screen.getByTestId('html-preview-access-levels');
    expect((levels.querySelector('input[value="standard"]') as HTMLInputElement).checked).toBe(true);
    expect((levels.querySelector('input[value="data"]') as HTMLInputElement).checked).toBe(false);
  });

  it('forgets a loosened level on another file — coming back asks again (QA SEC-004)', () => {
    setOverride(true);
    const { rerender } = render(<HtmlPreview content="<p>x</p>" />);
    fireEvent.click(screen.getByTestId('html-preview-access-button'));
    fireEvent.click(screen.getByTestId('html-preview-access-levels').querySelector('input[value="full"]')!);
    fireEvent.click(screen.getByRole('button', { name: /위험을 알고 적용|understand the risk/i }));
    expect(submitted.at(-1)?.access).toBe('full');
    act(() => useFileStore.setState({ openFile: { projectSlug: 'demo', path: 'other/page.html' } }));
    rerender(<HtmlPreview content="<p>y</p>" />);
    act(() => useFileStore.setState({ openFile: { projectSlug: 'demo', path: 'site/index.html' } }));
    rerender(<HtmlPreview content="<p>x</p>" />);
    expect(submitted.at(-1)?.access).toBe('standard');
    expect(iframe().getAttribute('sandbox')).not.toContain('allow-same-origin');
  });

  it('takes back the asset grant of each preview it replaces or closes (QA SEC-001)', () => {
    const revoke = vi.spyOn(fileSystemApi, 'revokeHtmlPreview').mockResolvedValue({ revoked: true });
    const { rerender, unmount } = render(<HtmlPreview content="<p>x</p>" />);
    const first = submitted.at(-1)!.previewId;
    rerender(<HtmlPreview content="<p>y</p>" />);
    expect(revoke).toHaveBeenCalledWith('demo', first);
    const second = submitted.at(-1)!.previewId;
    expect(second).not.toBe(first);
    unmount();
    expect(revoke).toHaveBeenLastCalledWith('demo', second);
    revoke.mockRestore();
  });

  it('takes the grant back when the tab closes or reloads — no React cleanup runs then (QA REL-002)', () => {
    const revoke = vi.spyOn(fileSystemApi, 'revokeHtmlPreview').mockResolvedValue({ revoked: true });
    render(<HtmlPreview content="<p>x</p>" />);
    const current = submitted.at(-1)!.previewId;
    window.dispatchEvent(new Event('pagehide'));
    expect(revoke).toHaveBeenCalledWith('demo', current);
    revoke.mockRestore();
  });

  it('names a blocked sensitive read and offers the sensitive-files level (owner decision 2026-12-23)', () => {
    setOverride(true);
    render(<HtmlPreview content="<p>x</p>" />);
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { hammocPreviewBlocked: 'secrets', url: '/x/abs/home/u/.ssh/id_rsa' },
        source: iframe().contentWindow,
      }));
    });
    expect(screen.getByTestId('html-preview-access-bar').textContent).toMatch(/민감|sensitive/i);
    fireEvent.click(screen.getByTestId('html-preview-access-button'));
    fireEvent.click(screen.getByTestId('html-preview-access-levels').querySelector('input[value="secrets"]')!);
    fireEvent.click(screen.getByRole('button', { name: /위험을 알고 적용|understand the risk/i }));
    expect(submitted.at(-1)?.access).toBe('secrets');
    // Still the opaque-origin sandbox — only "isolation off" runs as Hammoc.
    expect(iframe().getAttribute('sandbox')).not.toContain('allow-same-origin');
  });

  it('ignores reports from any other window', () => {
    setOverride(true);
    render(<HtmlPreview content="<p>x</p>" />);
    const before = screen.getByTestId('html-preview-access-bar').textContent;
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: { hammocPreviewBlocked: 'outside' }, source: window }));
    });
    expect(screen.getByTestId('html-preview-access-bar').textContent).toBe(before);
  });

  it('applying "isolation off" re-submits as full into a same-origin iframe; another file is standard again', () => {
    setOverride(true);
    const { rerender } = render(<HtmlPreview content="<p>x</p>" />);
    fireEvent.click(screen.getByTestId('html-preview-access-button'));
    fireEvent.click(screen.getByTestId('html-preview-access-levels').querySelector('input[value="full"]')!);
    fireEvent.click(screen.getByRole('button', { name: /위험을 알고 적용|understand the risk/i }));
    expect(submitted.at(-1)?.access).toBe('full');
    expect(iframe().getAttribute('sandbox')).toContain('allow-same-origin');

    act(() => useFileStore.setState({ openFile: { projectSlug: 'demo', path: 'other/page.html' } }));
    rerender(<HtmlPreview content="<p>y</p>" />);
    expect(submitted.at(-1)?.access).toBe('standard');
    expect(iframe().getAttribute('sandbox')).not.toContain('allow-same-origin');
  });

  it('turning the switch off drops a loosened preview back to standard', () => {
    setOverride(true);
    render(<HtmlPreview content="<p>x</p>" />);
    fireEvent.click(screen.getByTestId('html-preview-access-button'));
    fireEvent.click(screen.getByTestId('html-preview-access-levels').querySelector('input[value="outside"]')!);
    fireEvent.click(screen.getByRole('button', { name: /위험을 알고 적용|understand the risk/i }));
    expect(submitted.at(-1)?.access).toBe('outside');
    act(() => setOverride(false));
    expect(submitted.at(-1)?.access).toBe('standard');
  });
});
