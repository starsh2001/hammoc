/**
 * Story BS-55: a saved board config maps the badges there were when it was saved — a badge
 * added since (`todo` · `fixing`) takes its default column when the saved columns still have
 * it, and the saved mappings stay as they are.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BOARD_CONFIG, type BoardConfig } from '@hammoc/shared';

const readProjectSettings = vi.fn();
vi.mock('../projectService.js', () => ({ projectService: { readProjectSettings: (...a: unknown[]) => readProjectSettings(...a) } }));

const { boardService } = await import('../boardService.js');

/**
 * A config saved before BS-55: every badge of the time, none of the new two — a badge whose
 * column was removed points at the first column, as the config dialog saves it.
 */
function savedBefore(columns: BoardConfig['columns'], over: Record<string, string> = {}): BoardConfig {
  const ids = new Set(columns.map((c) => c.id));
  const badgeToColumn = Object.fromEntries(
    Object.entries(DEFAULT_BOARD_CONFIG.badgeToColumn)
      .filter(([badge]) => badge !== 'todo' && badge !== 'fixing')
      .map(([badge, column]) => [badge, ids.has(column) ? column : columns[0].id]),
  );
  return { columns, badgeToColumn: { ...badgeToColumn, ...over } };
}

afterEach(() => readProjectSettings.mockReset());

describe('boardService.readBoardLayout — badges added since a config was saved (Story BS-55)', () => {
  it('a new badge takes its default column when the saved columns have it; saved mappings are kept', async () => {
    readProjectSettings.mockResolvedValue({ boardConfig: savedBefore(DEFAULT_BOARD_CONFIG.columns, { 'in-progress': 'Review' }) });
    const { config } = await boardService.readBoardLayout('/abs/proj');
    expect(config.badgeToColumn).toMatchObject({ todo: 'ToDo', fixing: 'Doing', 'in-progress': 'Review' });
    expect(config.columns).toEqual(DEFAULT_BOARD_CONFIG.columns);
  });

  it('a new badge whose default column was removed stays unmapped (its cards land in the first column)', async () => {
    const columns = DEFAULT_BOARD_CONFIG.columns.filter((c) => c.id !== 'ToDo');
    readProjectSettings.mockResolvedValue({ boardConfig: savedBefore(columns) });
    const { config } = await boardService.readBoardLayout('/abs/proj');
    expect(config.badgeToColumn).not.toHaveProperty('todo');
    expect(config.badgeToColumn.fixing).toBe('Doing');
  });

  it('a config that already maps the new badges is returned as saved', async () => {
    const saved: BoardConfig = { ...DEFAULT_BOARD_CONFIG, badgeToColumn: { ...DEFAULT_BOARD_CONFIG.badgeToColumn, todo: 'Open', fixing: 'Review' } };
    readProjectSettings.mockResolvedValue({ boardConfig: saved });
    const { config } = await boardService.readBoardLayout('/abs/proj');
    expect(config).toEqual(saved);
  });

  it('no saved config is the default, which maps the new badges', async () => {
    readProjectSettings.mockResolvedValue({});
    const { config } = await boardService.readBoardLayout('/abs/proj');
    expect(config).toBe(DEFAULT_BOARD_CONFIG);
    expect(config.badgeToColumn).toMatchObject({ todo: 'ToDo', fixing: 'Doing' });
  });
});
