/**
 * Path Guard Middleware
 * Validates that requested paths stay within the project root.
 * Prevents path traversal attacks for file system API endpoints.
 * [Source: Story 11.1 - Task 2]
 */

import path from 'path';
import { isWithin, realTargetOf } from '../utils/pathContainment.js';
import { isGrantedNetworkShare } from '../utils/networkShareGrants.js';

/**
 * Validates a path for read-only access.
 * Read endpoints intentionally accept any local file — sessions reference
 * files outside the project root (other repos, home-dir configs, logs) and
 * opening them is harmless. Only null bytes and UNC/device paths (network
 * access) are rejected. Mutating endpoints go through validateProjectPath,
 * which still confines writes to the project root.
 * @param projectRoot Absolute path to the project root (base for relative paths)
 * @param requestedPath Relative or absolute path requested by the client
 * @returns Resolved absolute path
 */
export function validateReadPath(projectRoot: string, requestedPath: string): string {
  // Null byte check
  if (requestedPath.includes('\0')) {
    const err = new Error('Invalid path: null byte detected');
    (err as NodeJS.ErrnoException).code = 'PATH_TRAVERSAL';
    throw err;
  }

  // Block UNC/device paths (\\server\share, //server/share, \\?\...) to prevent network access —
  // except a share path the person opened after a warning (BS-49, networkShareGrants).
  if (isGrantedNetworkShare(requestedPath)) return path.win32.normalize(requestedPath.replace(/\//g, '\\'));
  if (requestedPath.startsWith('\\\\') || requestedPath.startsWith('//')) {
    const err = new Error('Invalid path: UNC paths are not allowed');
    (err as NodeJS.ErrnoException).code = 'PATH_TRAVERSAL';
    throw err;
  }

  // Resolve the path
  const resolvedPath = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(projectRoot, requestedPath);

  // Double-check resolved path isn't UNC (e.g. mixed separator input)
  const normalizedForUNC = resolvedPath.replace(/\//g, '\\');
  if (normalizedForUNC.startsWith('\\\\')) {
    const err = new Error('Invalid path: UNC paths are not allowed');
    (err as NodeJS.ErrnoException).code = 'PATH_TRAVERSAL';
    throw err;
  }

  return resolvedPath;
}

export function validateProjectPath(projectRoot: string, requestedPath: string): string {
  // 1. Null byte check
  if (requestedPath.includes('\0')) {
    const err = new Error('Invalid path: null byte detected');
    (err as NodeJS.ErrnoException).code = 'PATH_TRAVERSAL';
    throw err;
  }

  // 2. Block absolute paths (Unix: /, Windows: C:\, \\UNC)
  if (path.isAbsolute(requestedPath)) {
    const err = new Error('Invalid path: absolute paths are not allowed');
    (err as NodeJS.ErrnoException).code = 'PATH_TRAVERSAL';
    throw err;
  }

  // 3. Resolve the full path
  const resolvedPath = path.resolve(projectRoot, requestedPath);

  // 4. Ensure resolved path is within projectRoot
  const normalizedRoot = path.resolve(projectRoot) + path.sep;
  const normalizedResolved = path.resolve(resolvedPath);

  // Allow exact match (root itself) or child paths
  if (normalizedResolved !== path.resolve(projectRoot) && !normalizedResolved.startsWith(normalizedRoot)) {
    const err = new Error('Invalid path: path traversal detected');
    (err as NodeJS.ErrnoException).code = 'PATH_TRAVERSAL';
    throw err;
  }

  return resolvedPath;
}

/**
 * Link policy (RU-12.1.1 v2 #7, owner decision 2026-10-27 — same rule as the
 * harness, RU-10.1.1 #10): a path inside the project is followed only while its
 * real location — links, junctions and dangling links resolved — stays inside
 * the project's. A link committed to someone else's repository must not let the
 * explorer read, write or delete files outside it. Links within the project
 * (monorepo packages) are followed as before.
 */
export async function isInsideProjectOnDisk(absolutePath: string, realProjectRoot: string): Promise<boolean> {
  try {
    return isWithin(await realTargetOf(absolutePath), realProjectRoot);
  } catch {
    return false; // a link loop
  }
}

/** The project root's real location, the base {@link isInsideProjectOnDisk} compares against. */
export async function realProjectRootOf(projectRoot: string): Promise<string> {
  return realTargetOf(projectRoot).catch(() => path.resolve(projectRoot));
}

async function assertInsideProjectOnDisk(projectRoot: string, absolutePath: string): Promise<void> {
  if (!(await isInsideProjectOnDisk(absolutePath, await realProjectRootOf(projectRoot)))) {
    const err = new Error('Invalid path: leads outside the project through a link');
    (err as NodeJS.ErrnoException).code = 'PATH_TRAVERSAL';
    throw err;
  }
}

/** {@link validateProjectPath} plus the link policy ({@link isInsideProjectOnDisk}). */
export async function validateProjectPathOnDisk(projectRoot: string, requestedPath: string): Promise<string> {
  const resolvedPath = validateProjectPath(projectRoot, requestedPath);
  await assertInsideProjectOnDisk(projectRoot, resolvedPath);
  return resolvedPath;
}

/**
 * {@link validateReadPath} plus the link policy for paths inside the project.
 * A path named outside the project stays readable — only a project path that a
 * link carries elsewhere is refused.
 */
export async function validateReadPathOnDisk(projectRoot: string, requestedPath: string): Promise<string> {
  const resolvedPath = validateReadPath(projectRoot, requestedPath);
  if (isWithin(resolvedPath, projectRoot)) await assertInsideProjectOnDisk(projectRoot, resolvedPath);
  return resolvedPath;
}
