/**
 * MarkdownRenderer Tests
 * Story 4.4: Markdown Rendering - Task 6
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { useImageViewerStore } from '../../stores/imageViewerStore';

// Mock CodeBlock component
vi.mock('../CodeBlock', () => ({
  CodeBlock: ({ code, language }: { code: string; language?: string }) => (
    <div data-testid="code-block" data-language={language}>
      {code}
    </div>
  ),
}));

// fileStore mock
const mockRequestFileNavigation = vi.fn();
vi.mock('../../stores/fileStore', () => ({
  useFileStore: {
    getState: () => ({
      requestFileNavigation: mockRequestFileNavigation,
    }),
  },
}));

// Story BS-48: links that need the server's `locate` (absolute, folder-like) — unreachable
// by default, so the link opens as named; a test that needs an answer sets one.
const mockLocate = vi.fn();
vi.mock('../../services/api/fileSystem', () => ({
  fileSystemApi: { locate: (...args: unknown[]) => mockLocate(...args) },
}));

// messageStore mock
const mockGetMessageState = vi.fn().mockReturnValue({
  currentProjectSlug: 'test-project',
});
vi.mock('../../stores/messageStore', () => ({
  useMessageStore: {
    getState: () => mockGetMessageState(),
  },
}));

describe('MarkdownRenderer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetMessageState.mockReturnValue({ currentProjectSlug: 'test-project' });
    mockLocate.mockRejectedValue(new Error('offline'));
  });

  describe('basic markdown', () => {
    it('should render h1 heading', () => {
      render(<MarkdownRenderer content="# Hello" />);
      expect(
        screen.getByRole('heading', { level: 1, name: 'Hello' })
      ).toBeInTheDocument();
    });

    it('should render h2 heading', () => {
      render(<MarkdownRenderer content="## Subheading" />);
      expect(
        screen.getByRole('heading', { level: 2, name: 'Subheading' })
      ).toBeInTheDocument();
    });

    it('should render h3 heading', () => {
      render(<MarkdownRenderer content="### Section" />);
      expect(
        screen.getByRole('heading', { level: 3, name: 'Section' })
      ).toBeInTheDocument();
    });

    it('should render bold text', () => {
      render(<MarkdownRenderer content="**bold text**" />);
      const boldElement = screen.getByText('bold text');
      expect(boldElement.tagName).toBe('STRONG');
    });

    it('should render italic text', () => {
      render(<MarkdownRenderer content="*italic text*" />);
      const italicElement = screen.getByText('italic text');
      expect(italicElement.tagName).toBe('EM');
    });

    it('should render unordered list', () => {
      render(
        <MarkdownRenderer
          content={`- item 1
- item 2`}
        />
      );
      expect(screen.getByRole('list')).toBeInTheDocument();
      expect(screen.getAllByRole('listitem')).toHaveLength(2);
    });

    it('should render ordered list', () => {
      render(
        <MarkdownRenderer
          content={`1. first
2. second`}
        />
      );
      const list = screen.getByRole('list');
      expect(list.tagName).toBe('OL');
      expect(screen.getAllByRole('listitem')).toHaveLength(2);
    });

    it('should render paragraph', () => {
      render(<MarkdownRenderer content="This is a paragraph." />);
      expect(screen.getByText('This is a paragraph.')).toBeInTheDocument();
    });

    it('should render blockquote', () => {
      render(<MarkdownRenderer content="> This is a quote" />);
      const blockquote = screen.getByText('This is a quote');
      expect(blockquote.closest('blockquote')).toBeInTheDocument();
    });

    it('should render horizontal rule', () => {
      const { container } = render(<MarkdownRenderer content="---" />);
      expect(container.querySelector('hr')).toBeInTheDocument();
    });
  });

  describe('code rendering', () => {
    it('should render inline code with proper styling', () => {
      render(<MarkdownRenderer content="Use `npm install`" />);
      const code = screen.getByText('npm install');
      expect(code.tagName).toBe('CODE');
      expect(code).toHaveClass('bg-gray-100');
      expect(code).toHaveClass('font-mono');
    });

    it('should render code block with CodeBlock component', () => {
      render(
        <MarkdownRenderer content={'```javascript\nconst x = 1;\n```'} />
      );
      expect(screen.getByTestId('code-block')).toBeInTheDocument();
      expect(screen.getByTestId('code-block')).toHaveAttribute(
        'data-language',
        'javascript'
      );
    });

    it('should render code block without language', () => {
      render(<MarkdownRenderer content={'```\nplain code\n```'} />);
      expect(screen.getByTestId('code-block')).toBeInTheDocument();
    });

    it('should pass code content to CodeBlock', () => {
      render(
        <MarkdownRenderer content={'```typescript\nconst y = 2;\n```'} />
      );
      expect(screen.getByText('const y = 2;')).toBeInTheDocument();
    });
  });

  describe('links', () => {
    it('should render links with target="_blank"', () => {
      render(<MarkdownRenderer content="[Google](https://google.com)" />);
      const link = screen.getByRole('link', { name: 'Google' });
      expect(link).toHaveAttribute('target', '_blank');
    });

    it('should render links with rel="noopener noreferrer"', () => {
      render(<MarkdownRenderer content="[Example](https://example.com)" />);
      const link = screen.getByRole('link', { name: 'Example' });
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    });

    it('should render link href correctly', () => {
      render(<MarkdownRenderer content="[Click](https://test.com)" />);
      const link = screen.getByRole('link', { name: 'Click' });
      expect(link).toHaveAttribute('href', 'https://test.com');
    });
  });

  describe('tables (GFM)', () => {
    const tableMarkdown = `
| Header 1 | Header 2 |
|----------|----------|
| Cell 1   | Cell 2   |
| Cell 3   | Cell 4   |
`;

    it('should render table', () => {
      render(<MarkdownRenderer content={tableMarkdown} />);
      expect(screen.getByRole('table')).toBeInTheDocument();
    });

    it('should render table headers', () => {
      render(<MarkdownRenderer content={tableMarkdown} />);
      expect(screen.getByText('Header 1')).toBeInTheDocument();
      expect(screen.getByText('Header 2')).toBeInTheDocument();
    });

    it('should render table cells', () => {
      render(<MarkdownRenderer content={tableMarkdown} />);
      expect(screen.getByText('Cell 1')).toBeInTheDocument();
      expect(screen.getByText('Cell 2')).toBeInTheDocument();
      expect(screen.getByText('Cell 3')).toBeInTheDocument();
      expect(screen.getByText('Cell 4')).toBeInTheDocument();
    });

    // RU-03.2.3 v2 #17: a cell keeps a floor width, so a long token cannot squeeze a space-less
    // Korean cell to one syllable. verify7 new-A: only a long unbreakable token may wrap
    // anywhere — the whole cell wrapping anywhere split ordinary words and identifiers mid-word
    // in a narrow table. jsdom computes no table layout, so the rules are pinned by class and
    // markup; the drawn widths are the Z sweep's (Z-05-07, Z-06-01).
    it('gives every header and body cell a floor width without wrapping the whole cell anywhere', () => {
      const { container } = render(<MarkdownRenderer content={tableMarkdown} />);
      const cells = container.querySelectorAll('th, td');
      expect(cells).toHaveLength(6);
      for (const cell of cells) {
        expect(cell.className).toContain('min-w-24');
        expect(cell.className).not.toContain('wrap-anywhere');
      }
    });

    it('lets only a long unbreakable token in a cell wrap anywhere', () => {
      const token = 'a1b2c3d4e5'.repeat(8);
      const content = [
        '| Option | Component | Path |',
        '|---|---|---|',
        `| configuration | \`InteractiveResponseCard\` | see ${token} and \`${token}\` |`,
        '',
        `Outside a table ${token} stays as is.`,
      ].join('\n');
      const { container } = render(<MarkdownRenderer content={content} />);

      const folded = [...container.querySelectorAll('span.wrap-anywhere')];
      expect(folded.map((s) => s.textContent)).toEqual([token, token]);
      expect(folded.every((s) => s.closest('td'))).toBe(true);
      // The words around the token stay plain text in the cell.
      expect(folded[0].parentElement?.textContent).toBe(`see ${token} and ${token}`);

      // Ordinary words and identifiers are left whole; a code span keeps its own markup.
      expect(screen.getByText('configuration').tagName).toBe('TD');
      expect(screen.getByText('InteractiveResponseCard').tagName).toBe('CODE');
      expect(container.querySelector('p')?.querySelector('.wrap-anywhere')).toBeNull();
    });
  });

  describe('security (XSS prevention)', () => {
    it('should escape script tags', () => {
      render(<MarkdownRenderer content="<script>alert('xss')</script>" />);
      expect(screen.queryByRole('script')).toBeNull();
      // rehype-sanitize strips <script> tags entirely (content is not rendered)
      expect(screen.queryByText(/alert/)).toBeNull();
    });

    it('should escape onclick attributes', () => {
      const { container } = render(
        <MarkdownRenderer content='<div onclick="alert(1)">click</div>' />
      );
      const divs = container.querySelectorAll('div');
      divs.forEach((div) => {
        expect(div).not.toHaveAttribute('onclick');
      });
    });

    it('should escape img onerror', () => {
      render(
        <MarkdownRenderer content='<img src="x" onerror="alert(1)">' />
      );
      const img = screen.queryByRole('img');
      if (img) {
        expect(img).not.toHaveAttribute('onerror');
      }
    });

    it('should drop javascript: link URLs', () => {
      render(<MarkdownRenderer content="[x](javascript:alert(1))" />);
      expect(screen.getByText('x').closest('a')).not.toHaveAttribute('href');
    });

    // RU-03.2.3 verify12 new-A: a tag that names no HTML element is text someone wrote — the
    // sanitizer dropped it with its letters. Real elements are still markup.
    it('keeps a tag-shaped placeholder as text, and real elements as markup', () => {
      const { container } = render(
        <MarkdownRenderer content={'Rename <Component> to <my-widget>?\n\n<details><summary>More</summary>body</details>\n\nan <u>underlined</u> word\n\n<img src="x" onerror="alert(1)">'} />
      );
      expect(container.textContent).toContain('Rename <Component> to <my-widget>?');
      expect(container.querySelector('details summary')).toHaveTextContent('More');
      expect(container.textContent).toContain('an underlined word');
      expect(container.querySelector('img')).not.toHaveAttribute('onerror');
      expect(container.querySelector('component, my-widget')).toBeNull();
    });

    // RU-03.2.3 verify13 new-A: a capitalized name with lowercase letters is a component's even
    // where an HTML element shares it — `<Script>` took the rest of the question with it.
    it('keeps a component placeholder that shares an element name as text', () => {
      const { container } = render(
        <MarkdownRenderer content={'Replace <Link> with <Button>?\n\nUse <Image> from next/image?\n\nWrap it in <Script> from next/script, or keep it in _document? Pick one.\n\nKeep <Table> or <DataGrid>?'} />
      );
      expect(container.textContent).toContain('Replace <Link> with <Button>?');
      expect(container.textContent).toContain('Use <Image> from next/image?');
      expect(container.textContent).toContain('Wrap it in <Script> from next/script, or keep it in _document? Pick one.');
      expect(container.textContent).toContain('Keep <Table> or <DataGrid>?');
      expect(container.querySelector('a, button, img, table')).toBeNull();
    });

    it('still reads lowercase and all-caps tags that name an element as markup', () => {
      const { container } = render(
        <MarkdownRenderer content={'<details><summary>More</summary>body</details>\n\nan <u>underlined</u> word<BR>next\n\n<IMG SRC="x">'} />
      );
      expect(container.querySelector('details summary')).toHaveTextContent('More');
      expect(container.querySelector('br')).not.toBeNull();
      expect(container.querySelector('img')).not.toBeNull();
      expect(container.textContent).not.toContain('<');
    });

    it('keeps SVG children inside an svg block as markup', () => {
      const { container } = render(<MarkdownRenderer content={'<svg viewBox="0 0 1 1">\n<path d="M0 0"/>\n</svg>'} />);
      expect(container.textContent).not.toContain('<path');
    });

    // RU-03.2.3 verify13 new-D: inline HTML comes one tag per raw node and an HTML block ends at
    // a blank line, so the svg that holds a `<path>` is often in an earlier node.
    it('keeps SVG children as markup when the svg is inline or split by a blank line', () => {
      const { container } = render(
        <MarkdownRenderer content={'text <svg width="10"><path d="M0 0"/></svg> more\n\n<svg viewBox="0 0 1 1">\n<g>\n\n<path d="M0 0"/>\n</g>\n</svg>'} />
      );
      expect(container.textContent).not.toContain('<path');
      expect(container.textContent).not.toContain('</g');
      expect(container.textContent).toContain('text  more');
    });

    it('reads a placeholder after a closed or abandoned svg as text', () => {
      const { container } = render(
        <MarkdownRenderer content={'<svg><path d="M0 0"/></svg> then <Component>\n\nShould I draw it with <svg> or canvas?\n\nRename <Widget> later'} />
      );
      expect(container.textContent).toContain('then <Component>');
      expect(container.textContent).toContain('Rename <Widget> later');
    });

    // RU-03.2.3 verify14 new-F: an `<svg>` or `<math>` that never closes is a mention — read as
    // markup it took the placeholders after it in the same paragraph as its children.
    it('reads an svg or math that never closes as text, with the placeholders after it', () => {
      const { container } = render(
        <MarkdownRenderer content={'Should the logo be an inline <svg> or the <Logo> component?\n\nUse <math> for <Formula> or <Katex>?\n\ntext <svg><path d="M0 0"/></svg> more'} />
      );
      expect(container.textContent).toContain('Should the logo be an inline <svg> or the <Logo> component?');
      expect(container.textContent).toContain('Use <math> for <Formula> or <Katex>?');
      expect(container.textContent).toContain('text  more');
      expect(container.textContent).not.toContain('<path');
    });

    // RU-03.2.3 verify14 new-E: an unclosed `<style>`, `<iframe>` or `<script>` left the HTML
    // tokenizer in a raw text state that reads `&lt;` as letters, to the end of the message.
    it('reads a style, iframe or script that never closes as text, and the placeholders after it', () => {
      for (const element of ['style', 'iframe', 'script', 'xmp', 'noembed', 'noframes', 'plaintext', 'template']) {
        const { container, unmount } = render(
          <MarkdownRenderer content={`Keep it in a <${element}> block, or move it into <Widget>? Pick one.\n\nThen rename <Panel>.`} />
        );
        expect(container.textContent).toContain(`Keep it in a <${element}> block, or move it into <Widget>? Pick one.`);
        expect(container.textContent).toContain('Then rename <Panel>.');
        expect(container.textContent).not.toContain('&lt;');
        unmount();
      }
    });

    it('keeps a closed style block as markup and reads the placeholder after it', () => {
      const { container } = render(
        <MarkdownRenderer content={'<style>\np { color: red }\n</style>\n\nThen rename <Panel>.'} />
      );
      expect(container.textContent).not.toContain('<style');
      expect(container.textContent).toContain('Then rename <Panel>.');
      expect(container.textContent).not.toContain('&lt;');
    });
  });

  describe('keepLineBreaks', () => {
    it('shows a soft line break only when asked', () => {
      const { container, rerender } = render(<MarkdownRenderer content={'Line one\nLine two'} />);
      expect(container.querySelector('p br')).toBeNull();
      rerender(<MarkdownRenderer content={'Line one\nLine two'} keepLineBreaks />);
      expect(container.querySelectorAll('p br')).toHaveLength(1);
      expect(container.querySelector('p')!.textContent).toBe('Line one\nLine two');
    });

    it('leaves the newlines between blocks alone', () => {
      const { container } = render(<MarkdownRenderer content={'- first\n  - sub point\n- second'} keepLineBreaks />);
      expect(container.querySelector('br')).toBeNull();
    });
  });

  describe('accessibility', () => {
    it('should have proper heading hierarchy', () => {
      render(
        <MarkdownRenderer
          content={`# H1

## H2

### H3`}
        />
      );

      expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 2 })).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 3 })).toBeInTheDocument();
    });

    it('should have accessible lists', () => {
      render(
        <MarkdownRenderer
          content={`- item 1
- item 2`}
        />
      );

      expect(screen.getByRole('list')).toBeInTheDocument();
      expect(screen.getAllByRole('listitem')).toHaveLength(2);
    });

    it('should have accessible links with proper attributes', () => {
      render(<MarkdownRenderer content="[Accessible Link](https://a11y.com)" />);

      const link = screen.getByRole('link', { name: 'Accessible Link' });
      expect(link).toHaveAttribute('href');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    });
  });

  describe('props', () => {
    it('should accept isStreaming prop without error', () => {
      expect(() => {
        render(<MarkdownRenderer content="# Test" isStreaming={true} />);
      }).not.toThrow();
    });

    it('should pass onCodeCopy to CodeBlock', () => {
      const onCodeCopy = vi.fn();
      render(
        <MarkdownRenderer
          content={'```js\ncode\n```'}
          onCodeCopy={onCodeCopy}
        />
      );
      // CodeBlock is rendered (mocked, so we just check it exists)
      expect(screen.getByTestId('code-block')).toBeInTheDocument();
    });
  });

  describe('file links', () => {
    it('TC-MR-FL1: should render relative path file link without target="_blank"', () => {
      render(<MarkdownRenderer content="[app.ts](src/app.ts)" />);
      const link = screen.getByRole('link', { name: 'app.ts' });
      expect(link).toHaveAttribute('href', 'src/app.ts');
      expect(link).not.toHaveAttribute('target');
    });

    it('TC-MR-FL2: should call requestFileNavigation on file link click', () => {
      render(<MarkdownRenderer content="[app.ts](src/app.ts)" />);
      const link = screen.getByRole('link', { name: 'app.ts' });
      fireEvent.click(link);
      expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-project', 'src/app.ts', undefined);
    });

    it('TC-MR-FL3: should prevent default navigation on file link click', () => {
      render(<MarkdownRenderer content="[app.ts](src/app.ts)" />);
      const link = screen.getByRole('link', { name: 'app.ts' });
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      const preventDefaultSpy = vi.spyOn(event, 'preventDefault');
      link.dispatchEvent(event);
      expect(preventDefaultSpy).toHaveBeenCalled();
    });

    it('TC-MR-FL4: should open external URL links in new tab', () => {
      render(<MarkdownRenderer content="[Google](https://google.com)" />);
      const link = screen.getByRole('link', { name: 'Google' });
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    });

    it('TC-MR-FL5: should treat mailto: links as external', () => {
      render(<MarkdownRenderer content="[Email](mailto:test@test.com)" />);
      const link = screen.getByRole('link', { name: 'Email' });
      expect(link).toHaveAttribute('target', '_blank');
    });

    it('TC-MR-FL6: should treat anchor links as external', () => {
      render(<MarkdownRenderer content="[Section](#section)" />);
      const link = screen.getByRole('link', { name: 'Section' });
      expect(link).toHaveAttribute('target', '_blank');
    });

    it('TC-MR-FL7: should detect ./ relative paths as file links (opened without the ./ step)', () => {
      render(<MarkdownRenderer content="[readme](./README.md)" />);
      const link = screen.getByRole('link', { name: 'readme' });
      fireEvent.click(link);
      expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-project', 'README.md', undefined);
    });

    it('TC-MR-FL8: should not call requestFileNavigation when projectSlug is null', () => {
      mockGetMessageState.mockReturnValueOnce({ currentProjectSlug: null });
      render(<MarkdownRenderer content="[app.ts](src/app.ts)" />);
      const link = screen.getByRole('link', { name: 'app.ts' });
      fireEvent.click(link);
      expect(mockRequestFileNavigation).not.toHaveBeenCalled();
    });

    it('TC-MR-FL9: should set title attribute on file links', () => {
      render(<MarkdownRenderer content="[app.ts](src/app.ts)" />);
      const link = screen.getByRole('link', { name: 'app.ts' });
      expect(link).toHaveAttribute('title', '파일 열기: src/app.ts');
    });

    it('TC-MR-FL10: should treat blob: URLs as external (sanitized by react-markdown)', () => {
      render(<MarkdownRenderer content="[Blob](blob:http://localhost/uuid)" />);
      const el = screen.getByText('Blob');
      // react-markdown sanitizes blob: URLs (strips href), but the element is still rendered
      // as an external link with target="_blank"
      expect(el.closest('a')).toHaveAttribute('target', '_blank');
    });

    it('TC-MR-FL11: should treat ws:// URLs as external (sanitized by react-markdown)', () => {
      render(<MarkdownRenderer content="[WS](ws://localhost:8080)" />);
      const el = screen.getByText('WS');
      // react-markdown sanitizes ws: URLs (strips href), but the element is still rendered
      // as an external link with target="_blank"
      expect(el.closest('a')).toHaveAttribute('target', '_blank');
    });

    // Codex writes URI-style Windows links (/D:/repo/...) with a colon line suffix
    it('TC-MR-FL12: should strip the leading slash before a Windows drive letter', async () => {
      render(<MarkdownRenderer content="[main.ts](/D:/repo/app/src/main.ts)" />);
      const link = screen.getByRole('link', { name: 'main.ts' });
      fireEvent.click(link);
      await waitFor(() => expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-project', 'D:/repo/app/src/main.ts', undefined));
    });

    it('TC-MR-FL13: should parse a trailing colon line suffix as the target line', () => {
      render(<MarkdownRenderer content="[app.ts](src/app.ts:42)" />);
      const link = screen.getByRole('link', { name: 'app.ts' });
      fireEvent.click(link);
      expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-project', 'src/app.ts', 42);
    });

    it('TC-MR-FL14: should handle drive slash + line:column suffix together', async () => {
      render(<MarkdownRenderer content="[turn.ts](/D:/repo/app/turn.ts:300:5)" />);
      const link = screen.getByRole('link', { name: 'turn.ts' });
      fireEvent.click(link);
      await waitFor(() => expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-project', 'D:/repo/app/turn.ts', 300));
    });

    it('TC-MR-FL15: should leave Unix absolute paths untouched', async () => {
      render(<MarkdownRenderer content="[log](/tmp/out.log)" />);
      const link = screen.getByRole('link', { name: 'log' });
      fireEvent.click(link);
      await waitFor(() => expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-project', '/tmp/out.log', undefined));
    });

    // Codex also writes bare drive paths, sometimes in the <...> destination form
    it('TC-MR-FL16: should open a bare Windows drive path link', async () => {
      render(<MarkdownRenderer content="[main.ts](D:/repo/app/src/main.ts:12)" />);
      const link = screen.getByRole('link', { name: 'main.ts' });
      fireEvent.click(link);
      await waitFor(() => expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-project', 'D:/repo/app/src/main.ts', 12));
    });

    it('TC-MR-FL17: should open a bare drive path image link in the image viewer', async () => {
      render(<MarkdownRenderer content="[비교](<D:/repo/out/before after.jpg>)" />);
      fireEvent.click(screen.getByRole('link', { name: '비교' }));
      await waitFor(() => expect(useImageViewerStore.getState().openImage).not.toBeNull());
      expect(useImageViewerStore.getState().openImage).toEqual({
        type: 'file',
        projectSlug: 'test-project',
        path: 'D:/repo/out/before after.jpg',
      });
    });

    it('TC-MR-FL18: should serve a bare drive path inline image via /fs/raw', () => {
      render(<MarkdownRenderer content="![shot](D:/repo/out/shot.png)" />);
      expect(screen.getByRole('img', { name: 'shot' })).toHaveAttribute(
        'src',
        `/api/projects/test-project/fs/raw?path=${encodeURIComponent('D:/repo/out/shot.png')}`,
      );
    });

    // RU-03.2.3 v2 #3: a link opens in the renderer's project, relative to its base folder
    it('TC-MR-FL19: should resolve a relative link against the document\'s base folder', () => {
      render(<MarkdownRenderer content="[guide](./guide.md) [up](../../packages/a.ts#L3)" basePath="docs/code-review" />);
      fireEvent.click(screen.getByRole('link', { name: 'guide' }));
      expect(mockRequestFileNavigation).toHaveBeenLastCalledWith('test-project', 'docs/code-review/guide.md', undefined);
      fireEvent.click(screen.getByRole('link', { name: 'up' }));
      expect(mockRequestFileNavigation).toHaveBeenLastCalledWith('test-project', 'packages/a.ts', 3);
    });

    // Story BS-48: a folder link keeps its trailing slash through the base-folder resolve,
    // so it is looked up as a folder and revealed in a file explorer.
    it('TC-MR-FL19b: should reveal a folder link resolved against the base folder', async () => {
      const { useFolderRevealStore } = await import('../../stores/folderRevealStore');
      const { useProjectStore } = await import('../../stores/projectStore');
      useProjectStore.setState({ projects: [{ projectSlug: 'test-project', originalPath: '/root/proj' } as never] });
      mockLocate.mockResolvedValue({ kind: 'directory', path: '/root/proj/docs/guides' });
      render(<MarkdownRenderer content="[guides](./guides/)" basePath="docs" />);
      fireEvent.click(screen.getByRole('link', { name: 'guides' }));
      await waitFor(() => expect(useFolderRevealStore.getState().request).toMatchObject({ projectSlug: 'test-project', path: 'docs/guides' }));
      expect(mockLocate).toHaveBeenCalledWith('test-project', 'docs/guides');
      expect(mockRequestFileNavigation).not.toHaveBeenCalled();
      useFolderRevealStore.setState({ request: null });
      useProjectStore.setState({ projects: [] });
    });

    it('TC-MR-FL20: should resolve the same link the same way on a second click', () => {
      render(<MarkdownRenderer content="[guide](./guide.md)" basePath="docs" />);
      const link = screen.getByRole('link', { name: 'guide' });
      fireEvent.click(link);
      fireEvent.click(link);
      expect(mockRequestFileNavigation).toHaveBeenNthCalledWith(2, 'test-project', 'docs/guide.md', undefined);
    });

    it('TC-MR-FL21: should open a link in the project the renderer was given', () => {
      render(<MarkdownRenderer content="[config](src/config.ts)" projectSlug="project-a" />);
      fireEvent.click(screen.getByRole('link', { name: 'config' }));
      expect(mockRequestFileNavigation).toHaveBeenCalledWith('project-a', 'src/config.ts', undefined);
    });

    it('TC-MR-FL22: should open a link of a project preview with no conversation open', () => {
      mockGetMessageState.mockReturnValue({ currentProjectSlug: null });
      render(<MarkdownRenderer content="[config](src/config.ts)" projectSlug="project-a" />);
      fireEvent.click(screen.getByRole('link', { name: 'config' }));
      expect(mockRequestFileNavigation).toHaveBeenCalledWith('project-a', 'src/config.ts', undefined);
    });

    // RU-03.2.3 v2 #4: an absolute image path is not joined onto the base folder
    it.each([
      ['D:/repo/project/shot.png'],
      ['/home/u/project/shot.png'],
    ])('TC-MR-FL23: should leave the absolute image path %s whole under a base folder', (path) => {
      render(<MarkdownRenderer content={`![shot](${path})`} basePath="docs" />);
      expect(screen.getByRole('img', { name: 'shot' })).toHaveAttribute(
        'src',
        `/api/projects/test-project/fs/raw?path=${encodeURIComponent(path)}`,
      );
    });

    it('TC-MR-FL24: should still resolve a relative image path against the base folder', () => {
      render(<MarkdownRenderer content="![shot](../img/shot.png)" basePath="docs/guide" />);
      expect(screen.getByRole('img', { name: 'shot' })).toHaveAttribute(
        'src',
        `/api/projects/test-project/fs/raw?path=${encodeURIComponent('docs/img/shot.png')}`,
      );
    });

    // RU-03.2.3 v2 verify #3: a document opened by its absolute path keeps the base folder's root
    it.each([
      ['/home/u/proj/docs', '/home/u/proj/docs/guide.md', '/home/u/proj/a.md', '/home/u/proj/docs/pic.png'],
      ['D:\\repo\\proj\\docs', 'D:/repo/proj/docs/guide.md', 'D:/repo/proj/a.md', 'D:/repo/proj/docs/pic.png'],
    ])('TC-MR-FL25: should resolve links and images under the absolute base folder %s to absolute paths', async (base, guide, up, pic) => {
      render(<MarkdownRenderer content="[guide](./guide.md) [up](../a.md) ![pic](./pic.png)" basePath={base} />);
      fireEvent.click(screen.getByRole('link', { name: 'guide' }));
      await waitFor(() => expect(mockRequestFileNavigation).toHaveBeenLastCalledWith('test-project', guide, undefined));
      fireEvent.click(screen.getByRole('link', { name: 'up' }));
      await waitFor(() => expect(mockRequestFileNavigation).toHaveBeenLastCalledWith('test-project', up, undefined));
      expect(screen.getByRole('img', { name: 'pic' })).toHaveAttribute(
        'src',
        `/api/projects/test-project/fs/raw?path=${encodeURIComponent(pic)}`,
      );
    });

    it('TC-MR-FL25b: should refuse links under a network-share base folder, keeping its image path whole', () => {
      render(<MarkdownRenderer content="[guide](./guide.md) ![pic](./pic.png)" basePath={'\\\\nas\\share\\docs'} />);
      fireEvent.click(screen.getByRole('link', { name: 'guide' }));
      expect(mockRequestFileNavigation).not.toHaveBeenCalled();
      expect(mockLocate).not.toHaveBeenCalled();
      expect(screen.getByRole('img', { name: 'pic' })).toHaveAttribute(
        'src',
        `/api/projects/test-project/fs/raw?path=${encodeURIComponent('//nas/share/docs/pic.png')}`,
      );
    });

    it('TC-MR-FL26: should not climb above the root of an absolute base folder', async () => {
      render(<MarkdownRenderer content="[x](../../../x.md)" basePath="/home/u" />);
      fireEvent.click(screen.getByRole('link', { name: 'x' }));
      await waitFor(() => expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-project', '/x.md', undefined));
    });
  });

  // RU-03.2.3 v2 #25: an image that cannot load shows a broken-image marker, not a bare alt string
  describe('image load failure', () => {
    it('TC-MR-IMG1: should replace a failed external image with a marker carrying its alt text', () => {
      const { container } = render(<MarkdownRenderer content="![ext](http://10.255.255.1/x.png)" />);
      fireEvent.error(screen.getByRole('img', { name: 'ext' }));
      expect(container.querySelector('img')).toBeNull();
      const marker = screen.getByTestId('markdown-image-failed');
      expect(marker).toHaveTextContent('ext');
      expect(marker.querySelector('svg')).not.toBeNull();
      expect(marker).toHaveAttribute('title', '이미지를 불러오지 못했습니다');
      expect(marker).toHaveAccessibleName('ext — 이미지를 불러오지 못했습니다');
    });

    it('TC-MR-IMG2: should say the image failed to load when a failed image has no alt text', () => {
      const { container } = render(<MarkdownRenderer content="![](http://10.255.255.1/x.png)" />);
      fireEvent.error(container.querySelector('img')!);
      expect(container.querySelector('img')).toBeNull();
      expect(screen.getByTestId('markdown-image-failed')).toHaveTextContent('이미지를 불러오지 못했습니다');
    });

    it('TC-MR-IMG3: should mark a project-path image the server could not serve', () => {
      const { container } = render(<MarkdownRenderer content="![chart](out/chart.png)" />);
      expect(screen.getByRole('img', { name: 'chart' })).toHaveAttribute(
        'src',
        `/api/projects/test-project/fs/raw?path=${encodeURIComponent('out/chart.png')}`,
      );
      fireEvent.error(screen.getByRole('img', { name: 'chart' }));
      expect(container.querySelector('img')).toBeNull();
      expect(screen.getByTestId('markdown-image-failed')).toHaveTextContent('chart');
    });

    it('TC-MR-IMG4: should leave an image that loads as an image with no marker', () => {
      const { container } = render(<MarkdownRenderer content="![ok](out/ok.png)" />);
      fireEvent.load(screen.getByRole('img', { name: 'ok' }));
      expect(container.querySelector('img')).toHaveClass('max-w-full', 'h-auto', 'rounded');
      expect(screen.queryByTestId('markdown-image-failed')).toBeNull();
    });

    it('TC-MR-IMG5: should try again when the same slot gets a new address', () => {
      const { container, rerender } = render(<MarkdownRenderer content="![pic](a.png)" />);
      fireEvent.error(screen.getByRole('img', { name: 'pic' }));
      expect(screen.getByTestId('markdown-image-failed')).toBeInTheDocument();
      rerender(<MarkdownRenderer content="![pic](b.png)" />);
      expect(screen.queryByTestId('markdown-image-failed')).toBeNull();
      expect(container.querySelector('img')).toHaveAttribute(
        'src',
        `/api/projects/test-project/fs/raw?path=${encodeURIComponent('b.png')}`,
      );
    });
  });

  describe('edge cases', () => {
    it('should handle empty content', () => {
      const { container } = render(<MarkdownRenderer content="" />);
      expect(container.querySelector('.prose')).toBeInTheDocument();
    });

    it('should handle content with only whitespace', () => {
      const { container } = render(<MarkdownRenderer content="   \n\n   " />);
      expect(container.querySelector('.prose')).toBeInTheDocument();
    });

    it('should handle very long content', () => {
      const longContent = '# Title\n\n' + 'Lorem ipsum '.repeat(1000);
      const { container } = render(<MarkdownRenderer content={longContent} />);
      expect(container.querySelector('.prose')).toBeInTheDocument();
    });

    it('should handle mixed content types', () => {
      const mixedContent = `
# Heading

Regular paragraph with **bold** and *italic*.

- List item 1
- List item 2

\`\`\`javascript
const x = 1;
\`\`\`

| Col1 | Col2 |
|------|------|
| A    | B    |

[Link](https://example.com)
`;
      render(<MarkdownRenderer content={mixedContent} />);

      expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
      expect(screen.getByText('bold')).toBeInTheDocument();
      expect(screen.getByRole('list')).toBeInTheDocument();
      expect(screen.getByTestId('code-block')).toBeInTheDocument();
      expect(screen.getByRole('table')).toBeInTheDocument();
      expect(screen.getByRole('link')).toBeInTheDocument();
    });
  });
});
