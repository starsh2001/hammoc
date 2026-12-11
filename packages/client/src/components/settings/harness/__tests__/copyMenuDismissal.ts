/**
 * RU-11.1.1 v2 verify24 신규-A (verdict #41) — shared checks for the workbench copy menus.
 *
 * A card's ⋮ copy list closes like the app's other menus: Escape (the shared overlay stack)
 * and a press anywhere outside the open card's ⋮ wrapper. Pressing the same ⋮ again still
 * toggles it shut, pressing another card's ⋮ moves the list there in one press, and a press
 * on a list item is inside — it runs the item instead of being swallowed as an outside press.
 */

import { expect } from 'vitest';
import { fireEvent } from '@testing-library/react';

/** `kebabs` returns the ⋮ buttons of at least two cards, in list order. */
export function expectCopyMenuDismissal(kebabs: () => HTMLElement[]) {
  const a = () => kebabs()[0];
  const b = () => kebabs()[1];
  const listOf = (button: HTMLElement) => button.parentElement!.querySelector('ul');
  const open = (button: HTMLElement) => {
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(listOf(button)).not.toBeNull();
  };

  // ① Escape
  open(a());
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(a()).toHaveAttribute('aria-expanded', 'false');
  expect(listOf(a())).toBeNull();

  // ② a press outside the list
  open(a());
  fireEvent.mouseDown(document.body);
  expect(a()).toHaveAttribute('aria-expanded', 'false');
  expect(listOf(a())).toBeNull();

  // ④ the same ⋮ again — still a toggle
  open(a());
  fireEvent.mouseDown(a());
  fireEvent.click(a());
  expect(a()).toHaveAttribute('aria-expanded', 'false');

  // ⑤ another card's ⋮ moves the list there in one press
  open(a());
  fireEvent.mouseDown(b());
  fireEvent.click(b());
  expect(a()).toHaveAttribute('aria-expanded', 'false');
  expect(listOf(a())).toBeNull();
  expect(b()).toHaveAttribute('aria-expanded', 'true');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(b()).toHaveAttribute('aria-expanded', 'false');

  // ③ a press on a list item is inside — the item still runs (and closes the list)
  open(a());
  const item = listOf(a())!.querySelector('button')!;
  fireEvent.mouseDown(item);
  expect(item.isConnected).toBe(true);
  expect(a()).toHaveAttribute('aria-expanded', 'true');
  fireEvent.click(item);
  expect(a()).toHaveAttribute('aria-expanded', 'false');
}
