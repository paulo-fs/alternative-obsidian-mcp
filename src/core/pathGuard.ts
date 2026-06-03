import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Thrown when a path escapes the vault root boundary.
 * This is a security boundary — callers must not catch-and-ignore.
 */
export class PathTraversalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathTraversalError";
  }
}

/**
 * Returns the absolute path of `relPath` resolved under `vaultRoot`,
 * guaranteed to be inside (or equal to) `vaultRoot`.
 *
 * Security guarantees:
 *  1. Absolute `relPath` is rejected immediately (no joining at all).
 *  2. Lexical resolution via `path.resolve` catches `../` traversal.
 *  3. Separator-boundary check: `/vault` cannot contain `/vault-evil`
 *     (naive `startsWith` would allow this).
 *  4. Symlink escape: for existing paths (or their nearest existing parent
 *     directory), `fs.realpathSync` is used to resolve symlinks. If that
 *     realpath escapes the vault root, the call throws.
 *
 * @param vaultRoot - Absolute path to the vault directory.
 * @param relPath   - Relative path within the vault (untrusted input).
 * @returns Absolute path guaranteed to reside inside vaultRoot.
 * @throws PathTraversalError if the path escapes vaultRoot by any means.
 */
export function safeJoin(vaultRoot: string, relPath: string): string {
  // 1. Reject absolute paths outright (both POSIX "/" and Windows "C:\").
  //    path.isAbsolute handles both separators cross-platform.
  if (relPath !== "" && path.isAbsolute(relPath)) {
    throw new PathTraversalError(
      `Path traversal rejected: relPath must not be absolute ("${relPath}")`,
    );
  }

  // 2. Resolve the vault root to its real, canonical form so we compare
  //    apples-to-apples even if vaultRoot itself contains symlinks.
  //    On macOS, /tmp is a symlink to /private/tmp, so we must canonicalize
  //    both sides of the comparison — otherwise /tmp/vault/note.md would
  //    fail to match against canonical root /private/tmp/vault.
  let canonicalRoot: string;
  try {
    canonicalRoot = fs.realpathSync(vaultRoot);
  } catch {
    throw new Error(`vault root does not exist: ${vaultRoot}`);
  }

  // 3. Lexically resolve relPath against canonicalRoot (not the original
  //    vaultRoot), so both sides of the comparison are already canonical.
  const resolved = path.resolve(canonicalRoot, relPath);

  // 4. Lexical boundary check with separator-aware guard.
  //    We require that resolved === canonicalRoot  OR
  //    resolved starts with canonicalRoot + path.sep.
  //    This prevents "/vault-evil" from matching "/vault".
  assertInsideRoot(canonicalRoot, resolved, relPath);

  // 5. Symlink check on the resolved path (or its deepest existing ancestor).
  //    If the target (or a parent dir) is a symlink that points outside the
  //    vault, realpathSync will return a path outside canonicalRoot.
  const existingAncestor = deepestExistingPath(resolved);
  if (existingAncestor !== null) {
    const ancestorRealpath = fs.realpathSync(existingAncestor);

    // The realpath of the ancestor must also be inside the vault root.
    // If existingAncestor === resolved (path exists), this checks the full
    // path. If it's a parent dir, we verify the dir isn't a symlink escape.
    assertInsideRoot(canonicalRoot, ancestorRealpath, relPath);
  }

  return resolved;
}

/**
 * Asserts that `target` is inside `root` (or equal to it).
 * Uses separator-boundary comparison to avoid prefix collisions like:
 *   root  = /tmp/vault
 *   target = /tmp/vault-evil/note.md   ← must be rejected
 */
function assertInsideRoot(
  root: string,
  target: string,
  originalRelPath: string,
): void {
  // Equal to root is allowed (e.g. safeJoin(root, ""))
  if (target === root) return;

  // Must start with root + separator — not just root as a bare prefix.
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (!target.startsWith(rootWithSep)) {
    throw new PathTraversalError(
      `Path traversal rejected: "${originalRelPath}" resolves outside vault root`,
    );
  }
}

/**
 * Walks up the path hierarchy to find the deepest component that exists on
 * disk. Returns null only if no ancestor exists (which shouldn't happen for
 * any reasonable path since "/" always exists on POSIX).
 *
 * This allows symlink detection on paths that don't yet exist — we check
 * the deepest existing parent directory so a symlinked directory component
 * anywhere in the ancestry is still caught.
 */
function deepestExistingPath(p: string): string | null {
  let current = p;
  while (true) {
    try {
      fs.lstatSync(current); // lstat: does NOT follow the final symlink
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        // Reached filesystem root with nothing found
        return null;
      }
      current = parent;
    }
  }
}
