/**
 * MessageBubble Tests
 * [Source: Story 3.5 - Task 6, Story 4.3 - Task 5, 6, Story 4.4 - Task 7]
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MessageBubble } from '../MessageBubble';
import { useChatStore } from '../../stores/chatStore';
import type { HistoryMessage } from '@hammoc/shared';

// Mock formatRelativeTime
vi.mock('../../utils/formatters', () => ({
  formatRelativeTime: vi.fn(() => '5분 전'),
}));

// Mock MarkdownRenderer for controlled testing
vi.mock('../MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content, isStreaming }: { content: string; isStreaming?: boolean }) => (
    <div data-testid="markdown-renderer" data-streaming={isStreaming}>
      {content}
    </div>
  ),
}));

// Mock ThinkingBlock for controlled testing
vi.mock('../ThinkingBlock', () => ({
  ThinkingBlock: ({ content }: { content: string }) => (
    <div data-testid="thinking-block">{content}</div>
  ),
}));

describe('MessageBubble', () => {
  const userMessage: HistoryMessage = {
    id: 'msg-1',
    type: 'user',
    content: 'Hello, can you help me?',
    timestamp: '2026-01-15T10:00:00Z',
  };

  const assistantMessage: HistoryMessage = {
    id: 'msg-2',
    type: 'assistant',
    content: 'Of course! How can I help you today?',
    timestamp: '2026-01-15T10:00:05Z',
  };

  it('should render user message content', () => {
    render(<MessageBubble message={userMessage} />);

    expect(screen.getByText('Hello, can you help me?')).toBeInTheDocument();
  });

  it('should render assistant message content', () => {
    render(<MessageBubble message={assistantMessage} />);

    expect(screen.getByText('Of course! How can I help you today?')).toBeInTheDocument();
  });

  it('should display Claude label for assistant messages', () => {
    render(<MessageBubble message={assistantMessage} />);

    expect(screen.getByText('Claude')).toBeInTheDocument();
  });

  it('should not display Claude label for user messages', () => {
    render(<MessageBubble message={userMessage} />);

    expect(screen.queryByText('Claude')).not.toBeInTheDocument();
  });

  it('should display Codex label for assistant messages on a codex session', async () => {
    const { useChatStore } = await import('../../stores/chatStore');
    useChatStore.setState({ currentSessionProvider: 'codex' });
    try {
      render(<MessageBubble message={assistantMessage} />);
      expect(screen.getByText('Codex')).toBeInTheDocument();
      expect(screen.queryByText('Claude')).not.toBeInTheDocument();
    } finally {
      useChatStore.setState({ currentSessionProvider: 'claude' });
    }
  });

  it('should render formatted timestamp', () => {
    render(<MessageBubble message={userMessage} />);

    expect(screen.getByText('5분 전')).toBeInTheDocument();
  });

  it('should have user message aria label with timestamp', () => {
    render(<MessageBubble message={userMessage} />);

    expect(screen.getByRole('listitem')).toHaveAttribute('aria-label', '내 메시지, 5분 전');
  });

  it('should have assistant message aria label with timestamp', () => {
    render(<MessageBubble message={assistantMessage} />);

    expect(screen.getByRole('listitem')).toHaveAttribute('aria-label', 'Claude 메시지, 5분 전');
  });

  it('should align user messages to the right', () => {
    const { container } = render(<MessageBubble message={userMessage} />);

    const wrapper = container.firstChild as HTMLElement;
    expect(wrapper).toHaveClass('justify-end');
  });

  it('should align assistant messages to the left', () => {
    const { container } = render(<MessageBubble message={assistantMessage} />);

    const wrapper = container.firstChild as HTMLElement;
    expect(wrapper).toHaveClass('justify-start');
  });

  it('should preserve whitespace in message content', () => {
    const messageWithNewlines: HistoryMessage = {
      ...userMessage,
      content: 'Line 1\nLine 2\nLine 3',
    };

    render(<MessageBubble message={messageWithNewlines} />);

    const paragraph = screen.getByText(/Line 1/);
    expect(paragraph).toHaveClass('whitespace-pre-wrap');
  });

  // Story 4.3 - Task 5: Functionality tests
  describe('timestampMode', () => {
    it('should always show timestamp by default (always mode)', () => {
      const { container } = render(<MessageBubble message={userMessage} />);

      const timestamp = screen.getByText('5분 전');
      expect(timestamp).toBeInTheDocument();
      expect(container.querySelector('.opacity-100')).toBeInTheDocument();
    });

    it('should have opacity-0 for timestamp in hover mode initially', () => {
      const { container } = render(
        <MessageBubble message={userMessage} timestampMode="hover" />
      );

      const timestampDiv = container.querySelector('.text-xs');
      expect(timestampDiv).toHaveClass('opacity-0');
    });

    it('should show timestamp on hover in hover mode', async () => {
      const user = userEvent.setup();
      const { container } = render(
        <MessageBubble message={userMessage} timestampMode="hover" />
      );

      const bubble = screen.getByRole('listitem');
      await user.hover(bubble);

      const timestampDiv = container.querySelector('.text-xs');
      expect(timestampDiv).toHaveClass('opacity-100');
    });
  });

  describe('long messages', () => {
    it('should display full content without truncation (1000+ chars)', () => {
      const longContent = 'A'.repeat(1000);
      const longMessage: HistoryMessage = {
        ...userMessage,
        content: longContent,
      };
      render(<MessageBubble message={longMessage} />);

      expect(screen.getByText(longContent)).toBeInTheDocument();
    });

    it('should wrap long URLs correctly with break-words', () => {
      const messageWithUrl: HistoryMessage = {
        ...userMessage,
        content: 'https://example.com/very/long/url/that/should/wrap/properly/when/displayed',
      };
      const { container } = render(<MessageBubble message={messageWithUrl} />);

      const paragraph = container.querySelector('p');
      expect(paragraph).toHaveClass('break-words');
    });
  });

  // Story 25.1: MessageActionBar integration
  describe('MessageActionBar (Story 25.1)', () => {
    it('should render MessageActionBar for user messages', () => {
      render(<MessageBubble message={userMessage} />);

      expect(screen.getByTestId('message-action-bar')).toBeInTheDocument();
    });

    it('should render MessageActionBar for assistant messages', () => {
      render(<MessageBubble message={assistantMessage} />);

      expect(screen.getByTestId('message-action-bar')).toBeInTheDocument();
    });

    it('should forward onCopy callback to MessageActionBar', async () => {
      const user = userEvent.setup();
      const onCopy = vi.fn();
      render(<MessageBubble message={userMessage} onCopy={onCopy} />);

      await user.click(screen.getByRole('button', { name: /클립보드에 복사/i }));

      await waitFor(() => {
        expect(onCopy).toHaveBeenCalledWith('Hello, can you help me?');
      });
    });
  });

  describe('responsive width', () => {
    it('should have responsive max-width classes (90% mobile, 80% desktop)', () => {
      const { container } = render(<MessageBubble message={userMessage} />);

      const messageBox = container.querySelector('.max-w-\\[90\\%\\]');
      expect(messageBox).toBeInTheDocument();

      const desktopWidth = container.querySelector('.md\\:max-w-\\[80\\%\\]');
      expect(desktopWidth).toBeInTheDocument();
    });
  });

  describe('accessibility', () => {
    it('should include timestamp in aria-label for user message', () => {
      render(<MessageBubble message={userMessage} />);

      const bubble = screen.getByRole('listitem');
      expect(bubble.getAttribute('aria-label')).toContain('5분 전');
    });

    it('should include timestamp in aria-label for assistant message', () => {
      render(<MessageBubble message={assistantMessage} />);

      const bubble = screen.getByRole('listitem');
      expect(bubble.getAttribute('aria-label')).toContain('5분 전');
    });
  });

  // Story 7.4: ThinkingBlock is now rendered separately by ChatPage, not inside MessageBubble
  describe('thinking block (Story 7.4)', () => {
    it('should NOT render ThinkingBlock in MessageBubble (rendered separately by ChatPage)', () => {
      const messageWithThinking: HistoryMessage = {
        ...assistantMessage,
        thinking: 'Let me think about this...',
      };

      render(<MessageBubble message={messageWithThinking} />);

      // ThinkingBlock is now rendered as a separate card by ChatPage
      expect(screen.queryByTestId('thinking-block')).not.toBeInTheDocument();
    });

    it('should not render ThinkingBlock when assistant message has no thinking field', () => {
      render(<MessageBubble message={assistantMessage} />);

      expect(screen.queryByTestId('thinking-block')).not.toBeInTheDocument();
    });

    it('should not render ThinkingBlock for user messages even if thinking field exists', () => {
      const userWithThinking: HistoryMessage = {
        ...userMessage,
        thinking: 'This should not render',
      };

      render(<MessageBubble message={userWithThinking} />);

      expect(screen.queryByTestId('thinking-block')).not.toBeInTheDocument();
    });
  });

  // Story 4.4 - Task 7: Markdown rendering integration tests
  describe('markdown rendering (Story 4.4)', () => {
    it('should render assistant message with MarkdownRenderer', () => {
      render(<MessageBubble message={assistantMessage} />);

      expect(screen.getByTestId('markdown-renderer')).toBeInTheDocument();
    });

    it('should render user message as plain text (no MarkdownRenderer)', () => {
      render(<MessageBubble message={userMessage} />);

      expect(screen.queryByTestId('markdown-renderer')).not.toBeInTheDocument();
      // User message should be in a paragraph element
      const paragraph = screen.getByText('Hello, can you help me?');
      expect(paragraph.tagName).toBe('P');
    });

    it('should pass isStreaming prop to MarkdownRenderer', () => {
      render(<MessageBubble message={assistantMessage} isStreaming={true} />);

      const markdownRenderer = screen.getByTestId('markdown-renderer');
      expect(markdownRenderer).toHaveAttribute('data-streaming', 'true');
    });

    it('should render assistant message with code block via MarkdownRenderer', () => {
      const messageWithCode: HistoryMessage = {
        id: 'msg-code',
        type: 'assistant',
        content: 'Here is some code:\n```javascript\nconst x = 1;\n```',
        timestamp: '2026-01-15T10:00:10Z',
      };

      render(<MessageBubble message={messageWithCode} />);

      expect(screen.getByTestId('markdown-renderer')).toBeInTheDocument();
      expect(screen.getByText(/Here is some code/)).toBeInTheDocument();
    });

    it('should copy raw markdown content when copy button clicked for assistant message', async () => {
      const user = userEvent.setup();
      const onCopy = vi.fn();
      const markdownContent = '# Heading\n\n**Bold text** and `inline code`';
      const assistantWithMarkdown: HistoryMessage = {
        id: 'msg-md',
        type: 'assistant',
        content: markdownContent,
        timestamp: '2026-01-15T10:00:15Z',
      };

      render(<MessageBubble message={assistantWithMarkdown} onCopy={onCopy} />);

      const bubble = screen.getByRole('listitem');
      await user.hover(bubble);
      await user.click(screen.getByRole('button', { name: /클립보드에 복사/i }));

      await waitFor(() => {
        // Should copy the raw markdown, not rendered HTML
        expect(onCopy).toHaveBeenCalledWith(markdownContent);
      });
    });

    it('should render user message with markdown-like content as plain text', () => {
      const userWithMarkdown: HistoryMessage = {
        id: 'msg-user-md',
        type: 'user',
        content: '# This is not rendered as heading\n**not bold**',
        timestamp: '2026-01-15T10:00:20Z',
      };

      render(<MessageBubble message={userWithMarkdown} />);

      // Should NOT use MarkdownRenderer
      expect(screen.queryByTestId('markdown-renderer')).not.toBeInTheDocument();
      // Content should be plain text
      expect(screen.getByText(/# This is not rendered as heading/)).toBeInTheDocument();
    });
  });

  describe('PDF attachment rendering (Story BS-11)', () => {
    const pdfRef = { url: '', mimeType: 'application/pdf', name: 'report.pdf' };
    const imageRef = { url: '/api/projects/p/sessions/s/images/abc123.png', mimeType: 'image/png', name: 'image-1' };

    it('renders PDF attachment as icon + filename chip (no <img>)', () => {
      const msg: HistoryMessage = {
        id: 'msg-pdf',
        type: 'user',
        content: 'See attached PDF',
        timestamp: '2026-01-15T10:00:00Z',
        images: [pdfRef],
      };

      render(<MessageBubble message={msg} />);

      const chip = screen.getByTestId('pdf-attachment-bubble');
      expect(chip).toBeInTheDocument();
      expect(chip).toHaveTextContent('report.pdf');
      // No <img> rendered for the PDF (url is empty)
      expect(document.querySelector('img')).toBeNull();
    });

    it('does not fall into the "file attached" fallback for PDFs despite empty url', () => {
      const msg: HistoryMessage = {
        id: 'msg-pdf-2',
        type: 'user',
        content: 'PDF here',
        timestamp: '2026-01-15T10:00:00Z',
        images: [pdfRef],
      };

      render(<MessageBubble message={msg} />);

      // The generic no-url fallback text must NOT appear — PDF branch takes precedence
      expect(screen.queryByText('파일 첨부됨')).not.toBeInTheDocument();
      expect(screen.getByTestId('pdf-attachment-bubble')).toBeInTheDocument();
    });

    // RU-08 v2 #28: the engine dropped the attachment unread — the chip says so
    it('marks an attachment the engine could not read, and only that one', () => {
      const msg: HistoryMessage = {
        id: 'msg-unread',
        type: 'user',
        content: 'Dominant color?',
        timestamp: '2026-01-15T10:00:00Z',
        images: [
          { ...imageRef, name: 'tiny.png', unreadableByEngine: true },
          { url: '', mimeType: 'image/png', name: 'gone.png', unreadableByEngine: true },
          imageRef,
        ],
      };

      render(<MessageBubble message={msg} />);

      const marked = screen.getAllByTestId('image-unreadable-by-engine');
      expect(marked).toHaveLength(2);
      expect(marked[0]).toHaveTextContent('Codex 가 이 그림을 처리하지 못했습니다');
      expect(marked[0].querySelector('img')).toHaveAttribute('alt', 'tiny.png');
      expect(marked[1]).toHaveTextContent('파일 첨부됨');
      // The picture the engine did read renders bare.
      expect(screen.getByAltText('image-1').closest('[data-testid="image-unreadable-by-engine"]')).toBeNull();
    });

    it('renders mixed image + PDF attachments with their own branches', () => {
      const msg: HistoryMessage = {
        id: 'msg-mixed',
        type: 'user',
        content: 'Both kinds',
        timestamp: '2026-01-15T10:00:00Z',
        images: [imageRef, pdfRef],
      };

      render(<MessageBubble message={msg} />);

      // Image renders as <img>
      expect(screen.getByAltText('image-1')).toBeInTheDocument();
      // PDF renders as chip
      expect(screen.getByTestId('pdf-attachment-bubble')).toBeInTheDocument();
    });

    // RU-03.2.3 v2 #11: the viewer steps through the pictures only
    it('opens the viewer on the pictures only — a PDF or text attachment beside them is not a page', async () => {
      const { useImageViewerStore } = await import('../../stores/imageViewerStore');
      const imageRef2 = { url: '/api/projects/p/sessions/s/images/def456.png', mimeType: 'image/png', name: 'image-2' };
      const textRef = { url: '', mimeType: 'text/plain', name: 'notes.txt' };
      const msg: HistoryMessage = {
        id: 'msg-mixed-viewer',
        type: 'user',
        content: 'Mixed',
        timestamp: '2026-01-15T10:00:00Z',
        images: [pdfRef, imageRef, textRef, imageRef2],
      };

      render(<MessageBubble message={msg} />);
      const user = userEvent.setup();
      await user.click(screen.getByAltText('image-2'));

      expect(useImageViewerStore.getState().openImage).toEqual({
        type: 'urls',
        images: [imageRef, imageRef2],
        currentIndex: 1,
      });
      useImageViewerStore.getState().closeViewer();
    });

    it('does not open ImageViewer when PDF chip is clicked', async () => {
      const { useImageViewerStore } = await import('../../stores/imageViewerStore');
      const openSpy = vi.spyOn(useImageViewerStore.getState(), 'openImageViewerUrls');

      const msg: HistoryMessage = {
        id: 'msg-pdf-3',
        type: 'user',
        content: 'Click test',
        timestamp: '2026-01-15T10:00:00Z',
        images: [pdfRef],
      };

      render(<MessageBubble message={msg} />);

      const user = userEvent.setup();
      await user.click(screen.getByTestId('pdf-attachment-bubble'));

      expect(openSpy).not.toHaveBeenCalled();
      openSpy.mockRestore();
    });

    // Story BS-22 (AC20): the history text-attachment chip is rebuilt from the
    // recorded path note alone — nothing in the render path checks whether the
    // file still exists on disk. Deleting an upload from Settings › Attachment
    // Storage must therefore leave past conversations intact: the chip stays,
    // it is display-only (no click affordance that could half-open a viewer),
    // and the honest "file not found" only appears if the user opens the path
    // through the file explorer/editor, which already handles missing files.
    it('renders a text attachment chip from history data alone — deleted file cannot break it (BS-22 AC20)', async () => {
      const { useImageViewerStore } = await import('../../stores/imageViewerStore');
      const openSpy = vi.spyOn(useImageViewerStore.getState(), 'openImageViewerUrls');

      const msg: HistoryMessage = {
        id: 'msg-deleted-attachment',
        type: 'user',
        content: 'That file was deleted from .hammoc/uploads later',
        timestamp: '2026-01-15T10:00:00Z',
        images: [{ url: '', mimeType: 'text/plain', name: 'deleted-notes.txt' }],
      };

      render(<MessageBubble message={msg} />);

      // Chip renders with its recorded filename, as a chip (no <img>, no error UI).
      const chip = screen.getByTestId('text-attachment-bubble');
      expect(chip).toHaveTextContent('deleted-notes.txt');
      expect(document.querySelector('img')).toBeNull();
      expect(screen.queryByText('파일 첨부됨')).not.toBeInTheDocument();

      // Display-only: clicking must not launch any viewer.
      const user = userEvent.setup();
      await user.click(chip);
      expect(openSpy).not.toHaveBeenCalled();
      openSpy.mockRestore();
    });

    it('falls back to the generic attached-file text for a non-PDF ref without url', () => {
      const msg: HistoryMessage = {
        id: 'msg-nourl',
        type: 'user',
        content: 'Old session image',
        timestamp: '2026-01-15T10:00:00Z',
        images: [{ url: '', mimeType: 'image/png', name: 'lost.png' }],
      };

      render(<MessageBubble message={msg} />);

      expect(screen.getByText('파일 첨부됨')).toBeInTheDocument();
      expect(screen.queryByTestId('pdf-attachment-bubble')).not.toBeInTheDocument();
    });
  });

  // Story 57.4: the edit state lives in the chat store, so a bubble scrolled out of the
  // virtualized list (unmounted) and back keeps its draft, and a summary result opens
  // the form whether or not the bubble is mounted when it lands.
  describe('edit state across unmount (Story 57.4)', () => {
    const userMessage: HistoryMessage = {
      id: 'user-edit-1', type: 'user', content: 'original text', timestamp: '2026-10-03T00:00:00.000Z', parentId: 'prev-1',
    };

    it('keeps the typed draft when the editing bubble unmounts and remounts, without refocusing', async () => {
      useChatStore.getState().setEditingMessageUuid(userMessage.id);
      const { unmount } = render(<MessageBubble message={userMessage} onEditSubmit={vi.fn()} />);
      const textarea = screen.getByTestId('message-edit-textarea');
      expect(textarea).toHaveFocus();
      await userEvent.clear(textarea);
      await userEvent.type(textarea, 'half-typed draft');
      unmount();

      render(<MessageBubble message={userMessage} onEditSubmit={vi.fn()} />);
      const restored = screen.getByTestId('message-edit-textarea');
      expect(restored).toHaveValue('half-typed draft');
      expect(restored).not.toHaveFocus();
      useChatStore.getState().setEditingMessageUuid(null);
    });

    it('a summary that arrived while the bubble was unmounted opens its form with the summary on mount', () => {
      useChatStore.getState().openSummaryEdit(userMessage.id, 'the summary');
      render(<MessageBubble message={userMessage} onEditSubmit={vi.fn()} />);
      expect(screen.getByTestId('message-edit-textarea')).toHaveValue('the summary');
      expect(screen.getByTestId('summary-edit-hint')).toBeInTheDocument();
      useChatStore.getState().setEditingMessageUuid(null);
    });

    it('cancel closes the form and drops the draft', async () => {
      useChatStore.getState().setEditingMessageUuid(userMessage.id);
      render(<MessageBubble message={userMessage} onEditSubmit={vi.fn()} />);
      await userEvent.type(screen.getByTestId('message-edit-textarea'), ' more');
      await userEvent.click(screen.getByTestId('edit-cancel-button'));
      expect(useChatStore.getState().editingMessageUuid).toBeNull();
      expect(useChatStore.getState().editingDraft).toBeNull();
      expect(screen.queryByTestId('message-edit-textarea')).not.toBeInTheDocument();
    });

    it('an open form cannot be sent while a turn runs — the form and its text stay (RU-03.2.1 v2 #7)', async () => {
      const onEditSubmit = vi.fn();
      useChatStore.getState().setEditingMessageUuid(userMessage.id);
      const { rerender } = render(<MessageBubble message={userMessage} onEditSubmit={onEditSubmit} isStreaming />);
      const textarea = screen.getByTestId('message-edit-textarea');
      await userEvent.type(textarea, ' edited');

      expect(screen.getByTestId('edit-accept-button')).toBeDisabled();
      fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
      expect(onEditSubmit).not.toHaveBeenCalled();
      expect(screen.getByTestId('message-edit-textarea')).toHaveValue('original text edited');

      // The turn ended: the same edit goes.
      rerender(<MessageBubble message={userMessage} onEditSubmit={onEditSubmit} />);
      await userEvent.click(screen.getByTestId('edit-accept-button'));
      expect(onEditSubmit).toHaveBeenCalledWith(expect.objectContaining({ newText: 'original text edited' }));
    });
  });
});
