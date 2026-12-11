import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// The image runs the server straight from the copied workspace, so every package folder the npm
// package ships must be copied in too. bin/ is the npm entry point only (the image's CMD starts
// the server directly) and scripts/ is copied for the install step.
test('the Docker image copies every packages/ folder the npm package ships', () => {
  const files = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).files;
  const copied = [...readFileSync(path.join(root, 'Dockerfile'), 'utf8').matchAll(/^COPY\s+(.+)$/gm)]
    .flatMap((m) => m[1].trim().split(/\s+/).slice(0, -1))
    .map((src) => src.replace(/^\.\//, ''));
  const packageDirs = [...new Set(files.filter((f) => f.startsWith('packages/')).map((f) => f.split('/').slice(0, 2).join('/')))];
  for (const dir of packageDirs) {
    assert.ok(copied.some((src) => src === `${dir}/` || src === dir), `Dockerfile does not COPY ${dir}/`);
  }
});
