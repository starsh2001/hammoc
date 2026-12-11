#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RUNTIME_MANIFESTS = ['packages/server/package.json', 'packages/shared/package.json'];
const DEPENDENCY_GROUPS = ['dependencies', 'optionalDependencies'];

/** Compare the shipped runtime manifests with the standalone installation manifest. */
export function validateRuntimeDependencies(rootManifest, runtimeManifests) {
  const errors = [];

  for (const { manifestPath, manifest } of runtimeManifests) {
    for (const group of DEPENDENCY_GROUPS) {
      for (const [name, expected] of Object.entries(manifest[group] ?? {})) {
        // postinstall.cjs and bin/hammoc.js link the bundled shared package locally.
        if (name === '@hammoc/shared') continue;

        const source = `${manifestPath} ${group}[${JSON.stringify(name)}] = ${JSON.stringify(expected)}`;
        const otherGroup = group === 'dependencies' ? 'optionalDependencies' : 'dependencies';
        const actual = rootManifest[group]?.[name];
        const other = rootManifest[otherGroup]?.[name];

        if (other !== undefined) {
          errors.push(`${source}: root package.json declares it in ${otherGroup} (${JSON.stringify(other)}); it must be declared only in ${group}.`);
        }
        if (actual === undefined) {
          if (other === undefined) {
            const devNote = rootManifest.devDependencies?.[name] === undefined
              ? ''
              : ' A devDependencies entry does not ship as a runtime dependency.';
            errors.push(`${source}: missing from root package.json ${group}.${devNote}`);
          }
        } else if (actual !== expected) {
          errors.push(`${source}: root package.json ${group} has ${JSON.stringify(actual)}; the version spec must match exactly.`);
        }
      }
    }
  }

  return errors;
}

export function checkRuntimeDependencies(rootDir) {
  const readManifest = (relativePath) => JSON.parse(readFileSync(path.join(rootDir, relativePath), 'utf8'));
  return validateRuntimeDependencies(
    readManifest('package.json'),
    RUNTIME_MANIFESTS.map((manifestPath) => ({ manifestPath, manifest: readManifest(manifestPath) })),
  );
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const rootDir = process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  try {
    const errors = checkRuntimeDependencies(rootDir);
    if (errors.length > 0) {
      console.error(`Runtime dependency manifest check failed (${errors.length}):\n${errors.map((error) => `- ${error}`).join('\n')}`);
      process.exitCode = 1;
    } else {
      console.log('Runtime dependency manifests match (server/shared → root).');
    }
  } catch (error) {
    console.error(`Runtime dependency manifest check failed: ${error.message}`);
    process.exitCode = 1;
  }
}
