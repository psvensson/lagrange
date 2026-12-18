// Canonical direct-execution identity check for CLI scripts.
// Node's ESM loader resolves `import.meta.url` through realpath, whereas
// `process.argv[1]` keeps symlinked path segments; comparing resolved realpaths
// guarantees symlinked worktrees and launchers never turn a CLI entrypoint into
// a silent zero-work import, while imported modules stay strictly inert.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

function canonicalExistingPath(candidatePath) {
  if (typeof candidatePath !== 'string' || candidatePath.length === 0) return null;
  const resolved = path.resolve(candidatePath);
  if (!fs.existsSync(resolved)) return null;
  return fs.realpathSync(resolved);
}

/**
 * Return true iff `importMetaUrl` is the exact module executed directly as
 * `argv1` (comparing canonical realpaths across symlinks).
 * @param {string} importMetaUrl
 * @param {string|undefined} [argv1]
 * @return {boolean}
 */
export function isDirectExecution(importMetaUrl, argv1 = process.argv[1]) {
  if (typeof importMetaUrl !== 'string' || importMetaUrl.length === 0) return false;
  if (typeof argv1 !== 'string' || argv1.length === 0) return false;
  const modulePath = canonicalExistingPath(fileURLToPath(importMetaUrl));
  const invokedPath = canonicalExistingPath(argv1);
  return modulePath !== null && invokedPath !== null && modulePath === invokedPath;
}

/**
 * Canonicalize an existing root/checkout path across symlinks.
 * @param {string} directory
 * @return {string}
 */
export function canonicalizeDirectoryPath(directory) {
  const canonical = canonicalExistingPath(directory);
  return canonical ?? path.resolve(directory);
}
