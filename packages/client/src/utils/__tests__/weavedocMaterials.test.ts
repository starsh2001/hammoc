/**
 * weavedocMaterials Tests — the row's original-file name.
 *
 * RU-04.2.2 v2 verify12 신규-B (#23): the name used to fall back to the tail of
 * `source_path` whenever `originals` was empty, so a material with no original
 * file (a conversation, a user answer, an earlier document) showed its origin
 * handle as if it were a file name, while the detail said "no original file".
 */

import { describe, it, expect } from 'vitest';
import { originalName } from '../weavedocMaterials';
import { makeWeavedocMaterial } from '../../test-utils/weavedocFixtures';

describe('originalName', () => {
  it('names the originals the server listed', () => {
    expect(originalName(makeWeavedocMaterial('m001', { sourcePath: 'inbox/1차회의록.md', originals: ['source.md'] }))).toBe(
      'source.md',
    );
    expect(originalName(makeWeavedocMaterial('m001', { originals: ['source.md', 'source.pdf'] }))).toBe(
      'source.md, source.pdf',
    );
  });

  it('names nothing for a material with no original file, whatever its source_path looks like', () => {
    // A path-shaped handle: an earlier document, or a seed whose folder holds no `source.*`.
    expect(originalName(makeWeavedocMaterial('m003', { sourcePath: 'documents/d1/draft.md', originals: [] }))).toBeUndefined();
    // A user answer: the handle is the question answered.
    expect(originalName(makeWeavedocMaterial('m004', { sourcePath: '납기는 언제인가?', originals: [] }))).toBeUndefined();
  });

  it('reads an absent originals field (pre-0.11.0 server) as empty, as the detail does', () => {
    const material = makeWeavedocMaterial('m001', { sourcePath: 'inbox/회의록.md' });
    delete material.originals;
    expect(originalName(material)).toBeUndefined();
  });
});
