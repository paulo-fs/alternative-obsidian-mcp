import type { IndexRepository } from '../index/repository.js';

export class GraphService {
  private readonly repo: IndexRepository;

  constructor(repo: IndexRepository) {
    this.repo = repo;
  }

  /** FR-12: Returns distinct paths that link TO the given path. */
  backlinks(path: string): string[] {
    return this.repo.backlinks(path);
  }

  /**
   * FR-13: Returns resolved outgoing link destinations for path.
   * Filters out broken links (null dstPath) and deduplicates.
   */
  outgoing(path: string): string[] {
    const rows = this.repo.outgoing(path);
    const seen = new Set<string>();
    for (const row of rows) {
      if (row.dstPath !== null) {
        seen.add(row.dstPath);
      }
    }
    return Array.from(seen);
  }

  /**
   * FR-14: BFS over the UNDIRECTED neighborhood up to `depth` hops.
   * Neighbors(n) = outgoing(n) ∪ backlinks(n).
   * Excludes the start path. Returns distinct, sorted results.
   * Guards against cycles via a visited set.
   */
  related(path: string, depth = 1): string[] {
    if (depth <= 0) return [];

    const visited = new Set<string>([path]);
    let frontier: string[] = [path];

    for (let hop = 0; hop < depth; hop++) {
      const nextFrontier: string[] = [];
      for (const node of frontier) {
        const neighbors = [
          ...this.outgoing(node),
          ...this.repo.backlinks(node),
        ];
        for (const neighbor of neighbors) {
          if (!visited.has(neighbor)) {
            visited.add(neighbor);
            nextFrontier.push(neighbor);
          }
        }
      }
      frontier = nextFrontier;
      if (frontier.length === 0) break;
    }

    // Remove the start node and sort for determinism
    visited.delete(path);
    return Array.from(visited).sort();
  }

  /**
   * FR-15: Returns notes with NO resolved incoming AND NO resolved outgoing links.
   *
   * Design decision: a note that has only broken outgoing links (dstPath = null)
   * and no backlinks is treated as an orphan. A broken link is not a real
   * connection — the target note does not exist, so the link carries no graph
   * relationship. This is consistent with "sem conexões reais" (no real connections).
   */
  orphans(): string[] {
    const allPaths = this.repo.allPaths();
    return allPaths.filter((p) => {
      const hasBacklinks = this.repo.backlinks(p).length > 0;
      const hasResolvedOutgoing = this.outgoing(p).length > 0;
      return !hasBacklinks && !hasResolvedOutgoing;
    });
  }

  /** FR-16: Returns all links where the target does not exist (dst_path IS NULL). */
  brokenLinks(): { src: string; dstRaw: string }[] {
    return this.repo.brokenLinks();
  }
}
