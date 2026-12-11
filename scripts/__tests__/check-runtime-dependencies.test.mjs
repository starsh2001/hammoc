import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkRuntimeDependencies, validateRuntimeDependencies } from '../check-runtime-dependencies.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readManifest = (relativePath) => JSON.parse(readFileSync(path.join(rootDir, relativePath), 'utf8'));

function manifests() {
  return {
    root: readManifest('package.json'),
    runtimes: ['packages/server/package.json', 'packages/shared/package.json'].map((manifestPath) => ({
      manifestPath,
      manifest: readManifest(manifestPath),
    })),
  };
}

test('current shipped server and shared manifests are covered by the root package', () => {
  assert.deepEqual(checkRuntimeDependencies(rootDir), []);
});

for (const dependency of ['seek-bzip', '@modelcontextprotocol/sdk']) {
  test(`rejects the clean-install regression when ${dependency} is omitted from root`, () => {
    const { root, runtimes } = manifests();
    delete root.dependencies[dependency];
    const errors = validateRuntimeDependencies(root, runtimes);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes(`dependencies[${JSON.stringify(dependency)}]`));
    assert.match(errors[0], /packages\/server\/package\.json.*missing from root package\.json dependencies/);
  });
}

test('rejects treating the optional native runtime as a required root dependency', () => {
  const { root, runtimes } = manifests();
  root.dependencies['isolated-vm'] = root.optionalDependencies['isolated-vm'];
  delete root.optionalDependencies['isolated-vm'];
  const errors = validateRuntimeDependencies(root, runtimes);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /isolated-vm.*declares it in dependencies.*only in optionalDependencies/);
});

test('rejects marking a required runtime dependency as optional, even when both entries exist', () => {
  const { root, runtimes } = manifests();
  root.optionalDependencies['seek-bzip'] = root.dependencies['seek-bzip'];
  const errors = validateRuntimeDependencies(root, runtimes);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /seek-bzip.*declares it in optionalDependencies.*only in dependencies/);
});

for (const [group, dependency, changedVersion] of [
  ['dependencies', '@modelcontextprotocol/sdk', '^1.28.0'],
  ['optionalDependencies', 'isolated-vm', '^6.1.0'],
]) {
  test(`rejects a different ${group} version spec for ${dependency}`, () => {
    const { root, runtimes } = manifests();
    root[group][dependency] = changedVersion;
    const errors = validateRuntimeDependencies(root, runtimes);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes(JSON.stringify(changedVersion)));
    assert.match(errors[0], /version spec must match exactly/);
  });
}

test('checks future shared runtime dependencies but ignores development-only packages', () => {
  const { root, runtimes } = manifests();
  runtimes[1].manifest.dependencies = { 'future-shared-runtime': '^1.0.0' };
  root.devDependencies['future-shared-runtime'] = '^1.0.0';
  const errors = validateRuntimeDependencies(root, runtimes);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /packages\/shared\/package\.json.*future-shared-runtime.*devDependencies entry does not ship/);
});

test('allows the locally linked shared package without declaring it at root', () => {
  const { root, runtimes } = manifests();
  delete root.dependencies['@hammoc/shared'];
  runtimes[0].manifest.dependencies['@hammoc/shared'] = '*';
  assert.deepEqual(validateRuntimeDependencies(root, runtimes), []);
});
