/**
 * HtmlPreview — RU-12.2 v2 #22: the preview tells the server which file it is,
 * so relative CSS and images resolve against that file's folder.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act } from '@testing-library/react';
import { HtmlPreview } from '../HtmlPreview';
import { useFileStore } from '../../../stores/fileStore';

describe('HtmlPreview (RU-12.2 v2 #22)', () => {
  const submitted: Array<Record<string, string>> = [];
  let submitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    submitted.length = 0;
    submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (this: HTMLFormElement) {
      submitted.push(Object.fromEntries(new FormData(this).entries()) as Record<string, string>);
    });
    useFileStore.setState({ openFile: { projectSlug: 'demo', path: 'site/index.html' } });
  });

  afterEach(() => {
    submitSpy.mockRestore();
    useFileStore.setState({ openFile: null });
  });

  it('posts the previewed file path with the content', () => {
    const { container } = render(<HtmlPreview content="<link href='./style.css'>" />);

    const form = container.querySelector('form')!;
    expect(form.getAttribute('action')).toBe('/api/projects/demo/fs/html-preview');
    expect(submitted.at(-1)).toEqual({ content: "<link href='./style.css'>", path: 'site/index.html', access: 'standard', previewId: expect.stringMatching(/^hammoc-html-preview-/) });
  });

  // RU-12.2 v2 verify12 new-A: a reused iframe may have renamed itself (window.name) inside the
  // sandbox, so a re-submit by name could land on another same-origin window. Every submit
  // must target a freshly mounted iframe instead.
  it('re-submits into a fresh iframe after the project is relocated or the content changes', () => {
    const targets: Array<{ action: string; target: string; frame: HTMLIFrameElement | null; connected: boolean }> = [];
    submitSpy.mockImplementation(function (this: HTMLFormElement) {
      const frame = this.parentElement?.querySelector('iframe') ?? null;
      targets.push({ action: this.getAttribute('action')!, target: this.target, frame, connected: !!frame?.isConnected });
    });

    const { rerender } = render(<HtmlPreview content="<p>x</p>" />);
    act(() => useFileStore.getState().followRelocatedProject('demo', 'moved', false));
    rerender(<HtmlPreview content="<p>y</p>" />);

    expect(targets.map((t) => t.action)).toEqual([
      '/api/projects/demo/fs/html-preview',
      '/api/projects/moved/fs/html-preview',
      '/api/projects/moved/fs/html-preview',
    ]);
    for (const t of targets) {
      expect(t.connected).toBe(true);
      expect(t.frame?.getAttribute('name')).toBe(t.target);
    }
    expect(new Set(targets.map((t) => t.frame)).size).toBe(3);
  });

  // RU-12.2 v2 verify13 #31: the previewed document can open a same-origin window under the
  // iframe's name, and the browser's name lookup checks the submitting window itself first. A
  // fixed name would let a later preview from that window replace it, so every submit targets a
  // name of its own that no document can know in advance.
  it('targets a fresh, unguessable frame name on every submit', () => {
    const targets: string[] = [];
    submitSpy.mockImplementation(function (this: HTMLFormElement) {
      targets.push(this.target);
    });

    const { rerender, unmount } = render(<HtmlPreview content="<p>x</p>" />);
    rerender(<HtmlPreview content="<p>y</p>" />);
    unmount();
    render(<HtmlPreview content="<p>x</p>" />);

    expect(targets).toHaveLength(3);
    expect(new Set(targets).size).toBe(3);
    for (const target of targets) {
      expect(target).toMatch(/^hammoc-html-preview-[0-9a-f-]{36}$/);
    }
  });

  it('keeps the iframe sandbox without same-origin access', () => {
    const { container } = render(<HtmlPreview content="<p>x</p>" />);
    const sandbox = container.querySelector('iframe')!.getAttribute('sandbox')!;
    expect(sandbox.split(/\s+/)).not.toContain('allow-same-origin');
  });
});
