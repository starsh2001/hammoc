/**
 * PdfViewer — RU-12.2 v2
 * #11: the document gets pdf.js's predefined CMaps (older Korean PDFs name UniKS-UCS2-H).
 * #12: a link to another page (a table of contents) turns to that page.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';
import type { ReactNode } from 'react';
import { usePdfViewerStore } from '../../../stores/pdfViewerStore';

type DocumentProps = {
  children?: ReactNode;
  options?: { CMapReaderFactory?: new () => { fetch(arg: { name: string }): Promise<{ cMapData: Uint8Array; isCompressed: boolean }> } };
  onLoadSuccess?: (pdf: { numPages: number }) => void;
  onItemClick?: (arg: { pageNumber: number }) => void;
};

let lastDocumentProps: DocumentProps = {};

vi.mock('react-pdf', () => ({
  pdfjs: { GlobalWorkerOptions: {} },
  Document: (props: DocumentProps) => {
    lastDocumentProps = props;
    return <div data-testid="pdf-document">{props.children}</div>;
  },
  Page: ({ pageNumber }: { pageNumber: number }) => <div data-testid="pdf-page">{pageNumber}</div>,
}));
vi.mock('react-pdf/dist/Page/AnnotationLayer.css', () => ({}));
vi.mock('react-pdf/dist/Page/TextLayer.css', () => ({}));

let mockIsMobile = false;
vi.mock('../../../hooks/useIsMobile', () => ({ useIsMobile: () => mockIsMobile }));

import { PdfViewer } from '../PdfViewer';

describe('PdfViewer (RU-12.2 v2)', () => {
  beforeEach(() => {
    lastDocumentProps = {};
    mockIsMobile = false;
    act(() => usePdfViewerStore.getState().openPdfViewer('proj', 'docs/manual.pdf'));
  });

  afterEach(() => {
    cleanup();
    act(() => usePdfViewerStore.getState().closeViewer());
    vi.unstubAllGlobals();
  });

  // RU-12.2 v2 #37: the opaque panel covers the same inset box as a backdrop would, so a
  // click-to-close backdrop beneath it could never be clicked. Only the panel is rendered;
  // the viewer closes via ×, Escape, or browser back.
  it('#37: renders no hidden click-to-close backdrop under the panel', () => {
    render(<PdfViewer />);
    expect(screen.getByTestId('pdf-document')).toBeInTheDocument();

    expect(document.querySelector('.bg-black\\/50')).toBeNull();
    expect(document.querySelectorAll('.fixed.inset-0')).toHaveLength(1);
  });

  it('#11: hands pdf.js a reader for the bundled CMaps', async () => {
    render(<PdfViewer />);
    const Factory = lastDocumentProps.options?.CMapReaderFactory;
    expect(Factory).toBeDefined();

    const bytes = new Uint8Array([1, 2, 3]);
    const fetchMock = vi.fn(async () => new Response(bytes));
    vi.stubGlobal('fetch', fetchMock);

    const result = await new Factory!().fetch({ name: 'UniKS-UCS2-H' });

    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('UniKS-UCS2-H'));
    expect(result.isCompressed).toBe(true);
    expect(Array.from(result.cMapData)).toEqual([1, 2, 3]);
  });

  it('#12: a link to another page turns to that page', () => {
    render(<PdfViewer />);
    act(() => lastDocumentProps.onLoadSuccess?.({ numPages: 5 }));
    expect(screen.getByText('1 / 5')).toBeInTheDocument();

    act(() => lastDocumentProps.onItemClick?.({ pageNumber: 4 }));

    expect(screen.getByText('4 / 5')).toBeInTheDocument();
    expect(screen.getByTestId('pdf-page')).toHaveTextContent('4');
  });

  // RU-12.2 v2 #44: on a phone the ten controls (~322px) left the title a character or
  // two in a single row. Mobile stacks the title on its own line above the controls;
  // desktop keeps the single row. jsdom has no layout, so the structure is asserted.
  function headerParts() {
    const title = screen.getByText('docs/manual.pdf');
    const titleRow = title.parentElement!;
    // The download link is the only link in the viewer and sits in the control group.
    const controls = screen.getByRole('link').parentElement!;
    const header = titleRow.parentElement!;
    return { title, titleRow, controls, header };
  }

  it('#44: on mobile the title sits on its own line above the controls', () => {
    mockIsMobile = true;
    render(<PdfViewer />);
    const { title, titleRow, controls, header } = headerParts();

    expect(controls.parentElement).toBe(header);
    expect(titleRow).not.toBe(controls);
    expect(header).toHaveClass('flex-col');
    expect(header).not.toHaveClass('justify-between');
    expect(controls).toHaveClass('self-end');
    expect(controls).not.toHaveClass('ml-3');
    expect(title).toHaveAttribute('title', 'docs/manual.pdf');
  });

  it('#44: on desktop the header stays a single row', () => {
    render(<PdfViewer />);
    const { title, controls, header } = headerParts();

    expect(controls.parentElement).toBe(header);
    expect(header).not.toHaveClass('flex-col');
    expect(header).toHaveClass('items-center', 'justify-between');
    expect(controls).toHaveClass('ml-3');
    expect(title).toHaveAttribute('title', 'docs/manual.pdf');
  });
});
