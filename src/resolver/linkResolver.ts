import type { IndexRepository } from "../index/repository.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Strip .md extension and lowercase for case-insensitive comparison. */
function normalise(s: string): string {
  return s.replace(/\.md$/i, "").toLowerCase();
}

/** Basename of a vault-relative path (without .md). e.g. "folder/Note.md" → "note" */
function basename(path: string): string {
  const name = path.split("/").at(-1) ?? path;
  return normalise(name);
}

/** Folder part of a vault-relative path, lowercased. e.g. "a/b/note.md" → "a/b" */
function folder(path: string): string {
  const parts = path.split("/");
  return parts.slice(0, -1).join("/").toLowerCase();
}

/**
 * Disambiguation rule when multiple notes share the same basename.
 *
 * Precedence:
 *   1. Same folder as `fromPath` — exact folder match wins.
 *   2. Fewest path segments (shortest path).
 *   3. Lexicographic order (deterministic tie-break).
 */
function disambiguate(candidates: string[], fromPath: string): string {
  const fromFolder = folder(fromPath);

  // 1. Prefer same folder
  const sameFolder = candidates.filter((c) => folder(c) === fromFolder);
  if (sameFolder.length === 1) return sameFolder[0]!;
  // If multiple in same folder (shouldn't happen for the same basename, but be safe)
  const pool = sameFolder.length > 0 ? sameFolder : candidates;

  // 2. Fewest segments (shortest path)
  const minSegments = Math.min(...pool.map((c) => c.split("/").length));
  const shortest = pool.filter((c) => c.split("/").length === minSegments);

  // 3. Lexicographic tie-break (stable, deterministic)
  return shortest.slice().sort((a, b) => a.localeCompare(b))[0]!;
}

// ---------------------------------------------------------------------------
// LinkResolver
// ---------------------------------------------------------------------------

export class LinkResolver {
  private readonly repo: IndexRepository;

  /** name (lowercase, no .md) → path[] */
  private nameMap = new Map<string, string[]>();

  /** alias (lowercase) → path */
  private aliasMap = new Map<string, string>();

  /** normalised full path (lowercase, no .md) → original path */
  private pathMap = new Map<string, string>();

  constructor(repo: IndexRepository) {
    this.repo = repo;
    this.refresh();
  }

  /**
   * Rebuild internal name→path[] and alias→path maps from the repo.
   * Call after index changes.
   */
  refresh(): void {
    this.nameMap.clear();
    this.aliasMap.clear();
    this.pathMap.clear();

    for (const path of this.repo.allPaths()) {
      // Full-path map: normalised path (no .md, lowercase) → original
      this.pathMap.set(normalise(path), path);

      // Name map: basename → [paths]
      const name = basename(path);
      const existing = this.nameMap.get(name) ?? [];
      existing.push(path);
      this.nameMap.set(name, existing);
    }

    // Alias map: lowercase alias → path (first writer wins for duplicates)
    for (const { alias, path } of this.repo.allAliases()) {
      const key = alias.toLowerCase();
      if (!this.aliasMap.has(key)) {
        this.aliasMap.set(key, path);
      }
    }
  }

  /**
   * Resolve a wikilink target to a vault-relative path, or null if unresolved.
   *
   * `target` must NOT contain heading/block anchors (#heading, #^block) —
   * callers are responsible for stripping them before calling here.
   *
   * Resolution order:
   *   1. Path form (contains '/'): case-insensitive full-path match.
   *   2. Bare name: basename lookup (case-insensitive).
   *      - 0 matches → alias lookup; else null.
   *      - 1 match   → return it.
   *      - N matches → disambiguate (same folder > shortest > lexicographic).
   */
  resolve(target: string, fromPath: string): string | null {
    if (!target) return null;

    const normTarget = normalise(target);

    // --- Rule 1: path form (contains '/') ---
    if (target.includes("/")) {
      return this.pathMap.get(normTarget) ?? null;
    }

    // --- Rule 2: bare name ---
    const candidates = this.nameMap.get(normTarget);

    if (!candidates || candidates.length === 0) {
      // Fall back to alias lookup
      return this.aliasMap.get(normTarget) ?? null;
    }

    if (candidates.length === 1) {
      return candidates[0]!;
    }

    // Multiple candidates — disambiguate
    return disambiguate(candidates, fromPath);
  }
}
