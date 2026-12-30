/**
 * GrovespecTreeCard Tests
 * [Source: Story 42.3 - Task 6.1]
 *
 * Renders with the real i18n resources (ko forced by the test setup, 42.2
 * idiom) so key misses fail loudly. useIsMobile and fileStore are mocked —
 * the fileStore mock keeps requestFileNavigation in the SELECTOR state
 * because the card reads the action through a selector call.
 */

import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type {
  GrovespecNodeStatus,
  GrovespecStatusResponse,
  GrovespecTreeNode,
} from '@hammoc/shared';
import { GrovespecTreeCard } from '../GrovespecTreeCard';

const mockUseIsMobile = vi.fn((): boolean => false);
vi.mock('../../../../hooks/useIsMobile', () => ({
  useIsMobile: () => mockUseIsMobile(),
}));

const mockRequestFileNavigation = vi.fn();
vi.mock('../../../../stores/fileStore.js', () => ({
  useFileStore: (
    selector: (state: { requestFileNavigation: (slug: string, path: string) => void }) => unknown,
  ) => selector({ requestFileNavigation: mockRequestFileNavigation }),
}));

// Sentinel mock — detail behavior is GrovespecNodeDetail.test.tsx's concern
// (Story 42.4, Task 4.2); mocking keeps its fileSystemApi fetch out of here.
vi.mock('../GrovespecNodeDetail.js', () => ({
  GrovespecNodeDetail: ({ node }: { node: { id: string } }) => (
    <div data-testid="node-detail-sentinel">{node.id}</div>
  ),
}));

// ---------------------------------------------------------------------------
// Fixtures — `derived` is hand-specified (42.2 discipline); the card itself
// only consumes `tree`.
// ---------------------------------------------------------------------------

function node(
  id: string,
  name: string,
  opts?: {
    status?: string;
    role?: 'skeleton' | 'feature';
    blockedBy?: string[];
    filePath?: string;
    children?: GrovespecTreeNode[];
  },
): GrovespecTreeNode {
  return {
    id,
    name,
    ...(opts?.status !== undefined && { status: opts.status }),
    ...(opts?.role !== undefined && { role: opts.role }),
    ...(opts?.filePath !== undefined && { filePath: opts.filePath }),
    blockedBy: opts?.blockedBy ?? [],
    children: opts?.children ?? [],
  };
}

function emptyCounts(): Record<GrovespecNodeStatus, number> {
  return { sketch: 0, draft: 0, approved: 0, implemented: 0, reviewed: 0, fixed: 0, done: 0 };
}

function makeData(tree: GrovespecTreeNode[]): GrovespecStatusResponse {
  return {
    config: {
      paths: {
        brief: 'docs/brief.md',
        tree: 'docs/tree.md',
        conventions: 'docs/conventions.md',
        tasks: 'docs/tasks',
        ref: 'docs/ref',
        findings: 'docs/findings.md',
        restructuring: 'docs/restructuring.md',
        review: '.grovespec/review',
      },
    },
    tree,
    derived: {
      statusCounts: emptyCounts(),
      progress: { done: 0, total: 0 },
      nodeCount: 0,
      maxDepth: 0,
      actionableIds: [],
      confirmGateIds: [],
      escalated: [],
    },
    reviews: [],
    specDocs: {
      brief: { exists: true, path: 'docs/brief.md' },
      conventions: { exists: true, path: 'docs/conventions.md' },
      tree: { exists: true, path: 'docs/tree.md' },
      ref: { exists: false, path: 'docs/ref', fileCount: 0 },
      findings: { exists: false, path: 'docs/findings.md' },
      restructuring: { exists: false, path: 'docs/restructuring.md' },
      taskFileCount: 0,
    },
  };
}

/**
 * root shell (skeleton, done)
 * ├ auth module (feature, implemented, file)
 * ├ dashboard (skeleton, done, file)
 * │   └ panel (skeleton, draft, file)
 * │       └ widget (feature, sketch, file)
 * ├ billing (feature, sketch, blockedBy [TASK-2 unresolved, TASK-3 resolved], no file)
 * └ legacy (no role, out-of-enum status, no file)
 */
function fixtureTree(): GrovespecTreeNode[] {
  return [
    node('TASK-1', 'root shell', {
      status: 'done',
      role: 'skeleton',
      filePath: 'docs/tasks/TASK-1.md',
      children: [
        node('TASK-2', 'auth module', {
          status: 'implemented',
          role: 'feature',
          filePath: 'docs/tasks/TASK-2.md',
        }),
        node('TASK-3', 'dashboard', {
          status: 'done',
          role: 'skeleton',
          filePath: 'docs/tasks/TASK-3.md',
          children: [
            node('TASK-5', 'panel', {
              status: 'draft',
              role: 'skeleton',
              filePath: 'docs/tasks/TASK-5.md',
              children: [
                node('TASK-6', 'widget', {
                  status: 'sketch',
                  role: 'feature',
                  filePath: 'docs/tasks/TASK-6.md',
                }),
              ],
            }),
          ],
        }),
        node('TASK-4', 'billing', {
          status: 'sketch',
          role: 'feature',
          blockedBy: ['TASK-2', 'TASK-3'],
        }),
        node('TASK-7', 'legacy', { status: 'in-progress' }),
      ],
    }),
  ];
}

function renderCard(tree: GrovespecTreeNode[] = fixtureTree()) {
  return render(<GrovespecTreeCard data={makeData(tree)} projectSlug="test-slug" />);
}

/** The row div is the direct parent of the name span. */
function rowOf(name: string): HTMLElement {
  const row = screen.getByText(name).closest('div');
  if (!row) throw new Error(`row not found for ${name}`);
  return row;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUseIsMobile.mockReturnValue(false);
});

describe('GrovespecTreeCard — tree view rows', () => {
  it('renders dot, role icon, verbatim name, mono id, and presentation-map pill per row', () => {
    renderCard();

    // All nodes visible (default fully expanded).
    for (const name of ['root shell', 'auth module', 'dashboard', 'panel', 'widget', 'billing', 'legacy']) {
      expect(screen.getByText(name)).toBeInTheDocument();
    }

    const authRow = rowOf('auth module');
    expect(within(authRow).getByText('TASK-2')).toBeInTheDocument();
    expect(within(authRow).getByText('구현')).toBeInTheDocument();
    // Status dot from the presentation map (implemented → violet).
    expect(authRow.querySelector('.bg-violet-500')).not.toBeNull();
    // Role icons: feature → Leaf, skeleton → Folder.
    expect(authRow.querySelector('svg.lucide-leaf')).not.toBeNull();
    expect(rowOf('root shell').querySelector('svg.lucide-folder')).not.toBeNull();
  });

  it('renders the gray fallback pill for an out-of-enum status and a spacer for a missing role', () => {
    renderCard();

    const legacyRow = rowOf('legacy');
    expect(within(legacyRow).getByText('알 수 없음')).toBeInTheDocument();
    expect(legacyRow.querySelector('svg.lucide-folder')).toBeNull();
    expect(legacyRow.querySelector('svg.lucide-leaf')).toBeNull();
  });

  it('collapses and re-expands a subtree via the aria-expanded chevron button', () => {
    renderCard();

    const collapseBtn = screen.getByRole('button', { name: 'TASK-3 접기' });
    expect(collapseBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('panel')).toBeInTheDocument();
    expect(screen.getByText('widget')).toBeInTheDocument();

    fireEvent.click(collapseBtn);
    expect(screen.queryByText('panel')).not.toBeInTheDocument();
    expect(screen.queryByText('widget')).not.toBeInTheDocument();

    const expandBtn = screen.getByRole('button', { name: 'TASK-3 펼치기' });
    expect(expandBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(expandBtn);
    expect(screen.getByText('panel')).toBeInTheDocument();
    expect(screen.getByText('widget')).toBeInTheDocument();
  });

  it('mutes done and unresolved-blocked names and shows only the unresolved ids in the ⛓ chip', () => {
    renderCard();

    // done → muted; unresolved-blocked → muted; active → normal.
    expect(screen.getByText('dashboard')).toHaveClass('text-gray-500');
    expect(screen.getByText('billing')).toHaveClass('text-gray-500');
    expect(screen.getByText('auth module')).toHaveClass('text-gray-800');

    // blockedBy [TASK-2, TASK-3]: TASK-2 implemented (unresolved), TASK-3 done (resolved).
    const billingRow = rowOf('billing');
    expect(within(billingRow).getByText('⛓TASK-2')).toBeInTheDocument();
    expect(within(billingRow).queryByText(/TASK-3/)).not.toBeInTheDocument();
  });

  // jsdom does not lay out, so this pins the structure the layout rule rests on
  // (measured in headless Chromium: at 300px a depth-10 row keeps a 6rem name
  // and grows past the card into its horizontal scroll; at 800px nothing moves).
  it('keeps a readable name floor on indented rows and lets a deep row grow into the card scroll', () => {
    renderCard();

    const rows = screen.getAllByTestId('grovespec-tree-row');
    expect(rows).toHaveLength(7);
    for (const row of rows) {
      // Row width = max(card width, indent + fixed cells + name floor).
      expect(row).toHaveClass('min-w-min');
      const name = within(row).getByTestId('grovespec-tree-row-name');
      // Floor of 6rem (or the name's own width when shorter), natural width otherwise.
      expect(name).toHaveClass('w-24', 'max-w-max', 'basis-[content]');
      expect(name).not.toHaveClass('truncate');
      expect(name.firstElementChild).toHaveClass('block', 'truncate');
    }
    // The desktop ⛓ id list adds nothing to the row's min-content, so it still
    // truncates instead of widening the row (the mobile count: test below).
    expect(within(rowOf('billing')).getByText('⛓TASK-2')).toHaveClass('w-0', 'basis-[content]', 'truncate');
    // The scroll lives on the tree container.
    expect(rows[0].parentElement).toHaveClass('overflow-x-auto');
  });
});

describe('GrovespecTreeCard — file navigation (AC4)', () => {
  it('opens the task file through the FileText mini-button without leaving the tree view', () => {
    renderCard();

    fireEvent.click(screen.getByTitle('docs/tasks/TASK-2.md'));

    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'docs/tasks/TASK-2.md');
    // stopPropagation: the row's focus navigation must not fire.
    expect(screen.queryByText(/깊이/)).not.toBeInTheDocument();
    expect(screen.getByText('root shell')).toBeInTheDocument();
  });

  it('renders no file button when filePath is absent', () => {
    renderCard();

    // billing: leaf without filePath → no button at all in the row.
    expect(within(rowOf('billing')).queryAllByRole('button')).toHaveLength(0);
  });
});

describe('GrovespecTreeCard — focus view', () => {
  it('enters the focus view on row click: breadcrumb, depth badge, and one child layer only', () => {
    renderCard();

    fireEvent.click(screen.getByText('panel'));

    // Breadcrumb chain: root shell › dashboard › panel (current = non-button).
    expect(screen.getByRole('button', { name: 'root shell' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'dashboard' })).toBeInTheDocument();
    expect(screen.getByText('깊이 3')).toBeInTheDocument();
    // One layer: direct child visible, siblings of ancestors are not.
    expect(screen.getByText('widget')).toBeInTheDocument();
    expect(screen.queryByText('auth module')).not.toBeInTheDocument();
  });

  // jsdom does not lay out, so this pins the structure, as the tree view's test above does.
  it('scrolls the header and its children sideways together, like the tree view (owner decision 2026-12-28)', () => {
    renderCard();
    fireEvent.click(screen.getByText('dashboard'));

    const header = screen.getByTestId('grovespec-focus-header');
    const children = screen.getAllByTestId('grovespec-focus-child');
    const scroller = header.parentElement;
    expect(scroller).toHaveClass('overflow-x-auto');
    for (const row of [header, ...children]) {
      expect(scroller).toContainElement(row);
      // The badge and marks no longer squeeze the name: the row grows into the scroll instead.
      expect(row).toHaveClass('min-w-min', 'whitespace-nowrap');
      const name = within(row).getByTestId('grovespec-tree-row-name');
      expect(name).toHaveClass('w-24', 'max-w-max', 'basis-[content]');
      expect(name.firstElementChild).toHaveClass('block', 'truncate');
    }
    expect(within(header).getByText('깊이 2')).toHaveClass('flex-shrink-0');

    // A drill-in gets a fresh scroller — the new rows start at the left edge.
    fireEvent.click(within(children[0]).getByText('panel'));
    expect(screen.getByText('깊이 3')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-focus-header').parentElement).not.toBe(scroller);
  });

  it('re-focuses an ancestor from the breadcrumb', () => {
    renderCard();
    fireEvent.click(screen.getByText('panel'));

    fireEvent.click(screen.getByRole('button', { name: 'root shell' }));

    expect(screen.getByText('깊이 1')).toBeInTheDocument();
    expect(screen.getByText('auth module')).toBeInTheDocument();
    expect(screen.getByText('billing')).toBeInTheDocument();
    // Grandchildren stay hidden in the one-layer view.
    expect(screen.queryByText('panel')).not.toBeInTheDocument();
  });

  it('drills into a child that has children; clicking a leaf child is a no-op', () => {
    renderCard();
    fireEvent.click(screen.getByText('root shell'));

    // Leaf child click → no focus change.
    fireEvent.click(screen.getByText('auth module'));
    expect(screen.getByText('깊이 1')).toBeInTheDocument();

    // Child with children → drill in.
    fireEvent.click(screen.getByText('dashboard'));
    expect(screen.getByText('깊이 2')).toBeInTheDocument();
    expect(screen.getByText('panel')).toBeInTheDocument();
  });

  it('shows the leaf empty line when the focused node has no children', () => {
    renderCard();

    fireEvent.click(screen.getByText('auth module'));

    expect(screen.getByText('리프 노드 — 자식 없음')).toBeInTheDocument();
  });
});

describe('GrovespecTreeCard — empty tree', () => {
  it('renders the empty state line for an empty tree', () => {
    renderCard([]);

    expect(screen.getByText('트리 노드가 없습니다.')).toBeInTheDocument();
  });
});

describe('GrovespecTreeCard — device default view + toggle override (AC3)', () => {
  it('defaults to the tree view on desktop', () => {
    mockUseIsMobile.mockReturnValue(false);
    renderCard();

    expect(screen.getByText('auth module')).toBeInTheDocument();
    expect(screen.queryByText(/깊이/)).not.toBeInTheDocument();
  });

  it('defaults to the focus view (first root) on mobile', () => {
    mockUseIsMobile.mockReturnValue(true);
    renderCard();

    expect(screen.getByText('깊이 1')).toBeInTheDocument();
    // Appears twice (breadcrumb current + focus header) — both are focus-view surfaces.
    expect(screen.getAllByText('root shell').length).toBeGreaterThan(0);
    // Grandchildren hidden — this is the focus layer, not the tree.
    expect(screen.queryByText('panel')).not.toBeInTheDocument();
  });

  it('keeps the manual toggle choice over the device default (sticky override)', () => {
    mockUseIsMobile.mockReturnValue(true);
    const { rerender } = renderCard();

    fireEvent.click(screen.getByRole('button', { name: '트리' }));
    expect(screen.getByText('panel')).toBeInTheDocument();
    expect(screen.queryByText(/깊이/)).not.toBeInTheDocument();

    // Still mobile on re-render — the override must win over the device default.
    rerender(<GrovespecTreeCard data={makeData(fixtureTree())} projectSlug="test-slug" />);
    expect(screen.getByText('panel')).toBeInTheDocument();
    expect(screen.queryByText(/깊이/)).not.toBeInTheDocument();

    // And back to focus by hand.
    fireEvent.click(screen.getByRole('button', { name: '집중' }));
    expect(screen.getByText('깊이 1')).toBeInTheDocument();
  });
});

describe('GrovespecTreeCard — blocked chip is bounded on mobile', () => {
  it('collapses a wide blocked_by set to a count on mobile, keeping the full ids in the title', () => {
    mockUseIsMobile.mockReturnValue(true);
    const tree = [
      node('N-1', 'grove root', {
        status: 'draft',
        role: 'skeleton',
        children: [
          node('N-2', 'leap second', {
            status: 'sketch',
            role: 'feature',
            // 3 unresolved (all dangling → not done) — the case the mockup's
            // ≤1-blocker toy data never exercised, which overran the row.
            blockedBy: ['TASK-2', 'TASK-8', 'TASK-11'],
          }),
        ],
      }),
    ];
    renderCard(tree);

    // Mobile default = focus on the first root; the blocked child is the one visible layer.
    const childRow = rowOf('leap second');
    // Bounded count badge, NOT the comma-joined id list that pushed the pill off-screen.
    expect(within(childRow).getByText('⛓3')).toBeInTheDocument();
    expect(within(childRow).queryByText(/TASK-2,TASK-8/)).not.toBeInTheDocument();
    // Full ids stay reachable (title / hover / a11y).
    expect(within(childRow).getByText('⛓3')).toHaveAttribute('title', 'TASK-2,TASK-8,TASK-11');
  });

  // jsdom does not lay out, so this pins the structure (measured in headless
  // Chromium at 300px: with the desktop zero-contribution rule the count chip
  // was squeezed to 0px from depth 1–2 once the row widened past the card).
  it('keeps the bounded count at its own width in the mobile tree view so a widened row still shows it', () => {
    mockUseIsMobile.mockReturnValue(true);
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: '트리' }));

    const chip = within(rowOf('billing')).getByText('⛓1');
    expect(chip).toHaveClass('flex-shrink-0');
    // Not the desktop id-list rule (adds nothing to min-content, shrinks to 0).
    expect(chip).not.toHaveClass('w-0');
    expect(chip).not.toHaveClass('min-w-0');
    expect(chip).not.toHaveClass('truncate');
  });
});

describe('GrovespecTreeCard — node detail join (Story 42.4)', () => {
  it('renders the node detail below the focus view for the focused node', () => {
    renderCard();

    fireEvent.click(screen.getByText('panel'));

    expect(screen.getByTestId('node-detail-sentinel')).toHaveTextContent('TASK-5');
  });

  it('renders no node detail in the tree view', () => {
    renderCard();

    expect(screen.queryByTestId('node-detail-sentinel')).not.toBeInTheDocument();
  });
});

describe('GrovespecTreeCard — keyboard (BS-30)', () => {
  const header = () => screen.getByTestId('grovespec-focus-header');

  it('puts every tree row in the tab order as a button with no state attribute', () => {
    renderCard();

    for (const name of ['root shell', 'auth module', 'panel', 'billing']) {
      const row = rowOf(name);
      expect(row).toHaveAttribute('role', 'button');
      expect(row).toHaveAttribute('tabindex', '0');
      expect(row).not.toHaveAttribute('aria-expanded');
      expect(row).not.toHaveAttribute('aria-pressed');
    }
  });

  it.each([['Enter'], [' ']])(
    'enters the focus view from a tree row with %j and focuses the header',
    (key) => {
      renderCard();

      expect(fireEvent.keyDown(rowOf('panel'), { key })).toBe(false);

      expect(screen.getByText('깊이 3')).toBeInTheDocument();
      expect(document.activeElement).toBe(header());
      expect(header()).toHaveAttribute('tabindex', '-1');
      expect(header()).toHaveTextContent('panel');
    },
  );

  it('keeps chevron and file-button keys out of the tree row', () => {
    renderCard();

    const chevron = within(rowOf('dashboard')).getByRole('button', { expanded: true });
    fireEvent.keyDown(chevron, { key: 'Enter' });
    fireEvent.click(chevron);
    // The chevron collapsed the subtree; no focus-view navigation happened.
    expect(screen.queryByText('panel')).not.toBeInTheDocument();
    expect(screen.queryByText(/깊이/)).not.toBeInTheDocument();

    fireEvent.keyDown(screen.getByTitle('docs/tasks/TASK-2.md'), { key: 'Enter' });
    expect(screen.queryByText(/깊이/)).not.toBeInTheDocument();
  });

  it('drills into a child with grandchildren by keyboard; a leaf child is not a button', () => {
    renderCard();
    fireEvent.click(screen.getByText('root shell'));

    const leaf = rowOf('auth module');
    expect(leaf).not.toHaveAttribute('role');
    expect(leaf).not.toHaveAttribute('tabindex');

    const parent = rowOf('dashboard');
    expect(parent).toHaveAttribute('role', 'button');
    expect(parent).toHaveAttribute('tabindex', '0');

    // A file-button key inside the child row does not drill in.
    fireEvent.keyDown(within(parent).getByTitle('docs/tasks/TASK-3.md'), { key: 'Enter' });
    expect(screen.getByText('깊이 1')).toBeInTheDocument();

    fireEvent.keyDown(parent, { key: ' ' });
    expect(screen.getByText('깊이 2')).toBeInTheDocument();
    expect(document.activeElement).toBe(header());
    expect(header()).toHaveTextContent('dashboard');
  });

  it('moves focus to the new header after a breadcrumb jump', () => {
    renderCard();
    fireEvent.click(screen.getByText('panel'));
    const crumb = screen.getByRole('button', { name: 'root shell' });
    crumb.focus();

    fireEvent.click(crumb);

    expect(screen.getByText('깊이 1')).toBeInTheDocument();
    expect(document.activeElement).toBe(header());
  });

  it('does not take focus on first render (mobile focus view) or on a refetch fallback', () => {
    mockUseIsMobile.mockReturnValue(true);
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();

    const { rerender } = renderCard();
    expect(screen.getByText('깊이 1')).toBeInTheDocument();
    expect(document.activeElement).toBe(outside);

    // Drill in, park focus elsewhere, then a refetch drops the focused id.
    fireEvent.click(screen.getByText('dashboard'));
    outside.focus();
    rerender(
      <GrovespecTreeCard
        data={makeData([node('TASK-9', 'new root', { children: [node('TASK-10', 'kid')] })])}
        projectSlug="test-slug"
      />,
    );
    expect(header()).toHaveTextContent('new root');
    expect(document.activeElement).toBe(outside);

    outside.remove();
  });
});
