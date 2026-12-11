/**
 * Story 54.5 Task 2.4 — the HammocScript editor: the warning summary follows
 * the lint of the current value, and the API reference panel (collapsed by
 * default) renders every definition member with its description.
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { HAMMOC_SCRIPT_API_MEMBERS, HAMMOC_SCRIPT_HANDLE_MEMBERS } from '@hammoc/shared';

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value }: { value: string }) => <textarea data-testid="codemirror" value={value} readOnly />,
}));

import { HammocScriptEditor } from '../HammocScriptEditor';

describe('HammocScriptEditor', () => {
  it('summarizes the lint warnings of its value', async () => {
    const { rerender } = render(<HammocScriptEditor value="process.env.X; fetch('x');" aria-label="소스" />);
    expect(await screen.findByText('경고 2개 (경고가 있어도 실행할 수 있습니다)')).toBeInTheDocument();
    expect(screen.getByTestId('hammoc-lint-summary')).toHaveAttribute('role', 'status');
    rerender(<HammocScriptEditor value="const s = await api.session(); return 1;" aria-label="소스" />);
    // A clean value says nothing (the summary empties instead of "no warnings").
    await waitFor(() => expect(screen.getByTestId('hammoc-lint-summary')).toHaveTextContent(/^$/));
    expect(screen.queryByText(/경고/)).not.toBeInTheDocument();
  });

  it('opens the API reference with every api and handle member', async () => {
    render(<HammocScriptEditor value="" aria-label="소스" />);
    expect(screen.queryByTestId('hammoc-api-reference')).not.toBeInTheDocument();
    const toggle = screen.getByTestId('hammoc-api-reference-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    const members = await screen.findAllByTestId('hammoc-api-reference-member');
    expect(members).toHaveLength(HAMMOC_SCRIPT_API_MEMBERS.length + HAMMOC_SCRIPT_HANDLE_MEMBERS.length);
    expect(screen.getByText(`api.${HAMMOC_SCRIPT_API_MEMBERS.find((m) => m.name === 'session')!.signature}`)).toBeInTheDocument();
    expect(screen.getByText('세션에 한 턴을 보내고 응답 텍스트를 돌려줍니다.')).toBeInTheDocument();
  });
});
