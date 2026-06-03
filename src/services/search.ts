import type { IndexRepository, SearchHit } from "../index/repository.js";

export type { SearchHit };

/**
 * Sanitizes a raw user query string for safe use with SQLite FTS5 MATCH.
 *
 * FTS5 treats many characters as query syntax: `-`, `"`, `:`, `*`, `(`, `)`,
 * `^`, `NEAR`, boolean operators (AND/OR/NOT), etc. Passing raw user input
 * directly can cause SqliteError crashes (e.g. `knowledge-base` is parsed as
 * column `base`, `foo "bar` causes "unterminated string").
 *
 * Strategy:
 *   1. Split on whitespace to get individual tokens.
 *   2. Drop empty tokens.
 *   3. Wrap each token in FTS5 double-quoted literals, escaping any embedded
 *      `"` by doubling it (the FTS5 quoting convention).
 *   4. Join with spaces → implicit AND semantics between tokens.
 *   5. If no tokens remain (whitespace-only input), return null so callers
 *      can return [] without issuing a MATCH with an empty string.
 *
 * Examples:
 *   "knowledge-base"   → `"knowledge-base"`
 *   'foo "bar'         → `"foo" """bar"`  (inner " doubled)
 *   "a AND b"          → `"a" "AND" "b"`  (operators neutralized)
 *   "type:script"      → `"type:script"`
 *   "   "              → null (caller returns [])
 */
export function sanitizeFtsQuery(raw: string): string | null {
  const tokens = raw.split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  // Wrap each token in double-quoted FTS5 literal; escape embedded `"` by doubling.
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" ");
}

export interface QueryFilter {
  frontmatter?: Record<string, unknown>;
  tag?: string;
  text?: string;
}

export interface NoteRef {
  path: string;
  title: string;
}

// Large internal limit for text dimension in query() — we need a wide net to intersect.
const QUERY_TEXT_INTERNAL_LIMIT = 10_000;

export class SearchService {
  private readonly repo: IndexRepository;

  constructor(repo: IndexRepository) {
    this.repo = repo;
  }

  /**
   * BM25-ranked full-text search. Returns metadata+snippet only (NFR-1).
   * Empty/whitespace query returns []. Raw query is sanitized before passing
   * to FTS5 MATCH to prevent injection / SqliteError crashes (F1).
   */
  search(query: string, limit = 20): SearchHit[] {
    const safe = sanitizeFtsQuery(query);
    if (safe === null) return [];
    return this.repo.ftsSearch(safe, limit);
  }

  /**
   * Returns all notes tagged with `tag` as lightweight refs (path + title).
   */
  searchByTag(tag: string): NoteRef[] {
    const paths = this.repo.byTag(tag);
    return paths.map((path) => ({
      path,
      title: this.getTitle(path),
    }));
  }

  /**
   * Composed AND-query across the provided dimensions:
   *  - text: BM25 FTS match
   *  - tag: exact tag match
   *  - frontmatter: intersection of byFrontmatter(k,v) for each key in the object
   *
   * At least one dimension must be provided, otherwise throws.
   * Returns NoteRef[] capped at `limit` (default 50).
   */
  query(filter: QueryFilter, limit = 50): NoteRef[] {
    // Treat empty/whitespace text as absent so it doesn't bypass the no-dimension guard.
    const effectiveText =
      filter.text !== undefined && filter.text.trim() !== "" ? filter.text : undefined;

    const hasDimensions =
      effectiveText !== undefined ||
      filter.tag !== undefined ||
      (filter.frontmatter !== undefined && Object.keys(filter.frontmatter).length > 0);

    if (!hasDimensions) {
      throw new Error(
        "query() requires at least one filter dimension: text, tag, or frontmatter"
      );
    }

    // Collect the set of matching paths per dimension, then intersect.
    const sets: Set<string>[] = [];

    if (effectiveText !== undefined) {
      // Sanitize before MATCH to prevent FTS5 injection / SqliteError (F1).
      const safeText = sanitizeFtsQuery(effectiveText);
      // safeText should not be null here (effectiveText was already verified non-empty),
      // but guard defensively: treat null as no results from this dimension.
      const hits = safeText !== null
        ? this.repo.ftsSearch(safeText, QUERY_TEXT_INTERNAL_LIMIT)
        : [];
      sets.push(new Set(hits.map((h) => h.path)));
    }

    if (filter.tag !== undefined) {
      sets.push(new Set(this.repo.byTag(filter.tag)));
    }

    if (filter.frontmatter !== undefined) {
      for (const [key, value] of Object.entries(filter.frontmatter)) {
        sets.push(new Set(this.repo.byFrontmatter(key, value)));
      }
    }

    // Intersect all sets.
    const result = intersectAll(sets);

    return [...result]
      .slice(0, limit)
      .map((path) => ({ path, title: this.getTitle(path) }));
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /** Lightweight title lookup — uses getNote but returns only the title string. */
  private getTitle(path: string): string {
    return this.repo.getNote(path)?.title ?? path;
  }
}

/**
 * Intersects an array of Sets. Returns a new Set with elements present in ALL sets.
 * If `sets` is empty, returns an empty Set (safety guard — callers should always provide ≥1).
 */
function intersectAll(sets: Set<string>[]): Set<string> {
  if (sets.length === 0) return new Set();
  let result = sets[0];
  for (let i = 1; i < sets.length; i++) {
    const next = sets[i];
    result = new Set([...result].filter((v) => next.has(v)));
  }
  return result;
}
