/**
 * RU-13.2 v2 verify27 new-A (verdict #33, owner answer Q52) — "no 44px touch limit on the
 * mobile layout; the previous layout was best". The touch-target rule of verdict #26-#28
 * (a `touch:` variant for "coarse pointer or under 768px", a `tap-target` press-area
 * utility, and a JS hook reading the same condition) grew buttons, chips, tabs and rows on
 * phones and folded or moved controls. It was taken back to the layout before it; this
 * guards that the rule and its uses do not come back.
 *
 * The touch checks that predate the rule stay: `matchMedia('(pointer: coarse)')` in the
 * chat input and the Hami button/input, and the one `pointer-fine:` variant.
 */

import { describe, it, expect } from 'vitest';
import indexCss from '../index.css?raw';

const SOURCES = import.meta.glob(['../**/*.{ts,tsx,css}', '!../**/__tests__/**', '!../**/*.test.{ts,tsx}'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

describe('no touch-target rule (RU-13.2 v2 verify27, owner answer Q52)', () => {
  it('index.css defines no touch variant and no press-area utility', () => {
    expect(indexCss).not.toMatch(/@custom-variant\s+touch\b/);
    expect(indexCss).not.toMatch(/@utility\s+tap-target\b/);
  });

  it('no client source uses a touch: class, tap-target or the touch layout hook', () => {
    expect(Object.keys(SOURCES).length).toBeGreaterThan(100);
    const offenders: string[] = [];
    for (const [file, src] of Object.entries(SOURCES)) {
      src.split('\n').forEach((line, i) => {
        // `touch:` as a class variant (not a `touch: Touch` type annotation)
        if (/(^|[\s'"`{(])touch:[a-z[-]/.test(line) || /\btap-target\b/.test(line) || /\buseTouchLayout\b/.test(line)) {
          offenders.push(`${file}:${i + 1}: ${line.trim().slice(0, 120)}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});
