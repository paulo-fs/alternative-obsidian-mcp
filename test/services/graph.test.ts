import { describe, it, expect, beforeEach } from "vitest";
import { openDatabase } from "../../src/index/schema.js";
import { IndexRepository, type NoteRecord } from "../../src/index/repository.js";
import { GraphService } from "../../src/services/graph.js";
import type Database from "better-sqlite3";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeDb(): Database.Database {
  return openDatabase(":memory:");
}

function makeNote(path: string, overrides: Partial<NoteRecord> = {}): NoteRecord {
  return {
    path,
    title: path,
    mtime: 1700000000000,
    frontmatter: {},
    body: "",
    links: [],
    tags: [],
    aliases: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Test graph topology:
//   A → B (resolved)
//   B → C (resolved)
//   D     (isolated, no links at all)
//   E → missing (broken link, dst_path = null)
//
// Notes indexed: A, B, C, D, E
// "missing" is NOT indexed as a note.
// ---------------------------------------------------------------------------

describe("GraphService", () => {
  let db: Database.Database;
  let repo: IndexRepository;
  let graph: GraphService;

  beforeEach(() => {
    db = makeDb();
    repo = new IndexRepository(db);

    // Index all real notes
    repo.upsertNote(makeNote("A.md", {
      links: [{ raw: "[[B]]", target: "B", dstPath: "B.md", type: "wikilink" }],
    }));
    repo.upsertNote(makeNote("B.md", {
      links: [{ raw: "[[C]]", target: "C", dstPath: "C.md", type: "wikilink" }],
    }));
    repo.upsertNote(makeNote("C.md"));
    repo.upsertNote(makeNote("D.md"));
    repo.upsertNote(makeNote("E.md", {
      links: [{ raw: "[[missing]]", target: "missing", dstPath: null, type: "wikilink" }],
    }));

    graph = new GraphService(repo);
  });

  // -------------------------------------------------------------------------
  // FR-12: backlinks
  // -------------------------------------------------------------------------

  describe("backlinks (FR-12)", () => {
    it("returns sources that link to the given path", () => {
      expect(graph.backlinks("B.md")).toEqual(["A.md"]);
    });

    it("returns multiple backlinks when more than one note links to the path", () => {
      // Add second note linking to B
      repo.upsertNote(makeNote("X.md", {
        links: [{ raw: "[[B]]", target: "B", dstPath: "B.md", type: "wikilink" }],
      }));
      const result = graph.backlinks("B.md");
      expect(result).toContain("A.md");
      expect(result).toContain("X.md");
    });

    it("returns empty array for a note with no backlinks", () => {
      expect(graph.backlinks("A.md")).toEqual([]);
    });

    it("returns empty array for an isolated note", () => {
      expect(graph.backlinks("D.md")).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // FR-13: outgoing — resolved paths only, distinct
  // -------------------------------------------------------------------------

  describe("outgoing (FR-13)", () => {
    it("returns resolved dst paths for a note with outgoing links", () => {
      expect(graph.outgoing("A.md")).toEqual(["B.md"]);
    });

    it("filters out null dst_path (broken links)", () => {
      // E only has a broken link (dstPath = null)
      expect(graph.outgoing("E.md")).toEqual([]);
    });

    it("deduplicates when the same target appears more than once", () => {
      repo.upsertNote(makeNote("Z.md", {
        links: [
          { raw: "[[B]]", target: "B", dstPath: "B.md", type: "wikilink" },
          { raw: "[[B]]", target: "B", dstPath: "B.md", type: "wikilink" },
        ],
      }));
      const result = graph.outgoing("Z.md");
      expect(result).toEqual(["B.md"]);
    });

    it("returns empty array for an isolated note", () => {
      expect(graph.outgoing("D.md")).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // FR-14: related — BFS over undirected neighborhood
  // -------------------------------------------------------------------------

  describe("related (FR-14)", () => {
    it("depth=1 returns direct neighbors (outgoing + backlinks) of A", () => {
      // A → B (outgoing); nothing links to A
      const result = graph.related("A.md", 1);
      expect(result).toContain("B.md");
      expect(result).not.toContain("A.md"); // never includes self
      expect(result).not.toContain("C.md"); // C is 2 hops away
    });

    it("depth=1 default equals explicit depth=1", () => {
      expect(graph.related("A.md")).toEqual(graph.related("A.md", 1));
    });

    it("depth=2 reaches C via B from A", () => {
      const result = graph.related("A.md", 2);
      expect(result).toContain("B.md");
      expect(result).toContain("C.md");
    });

    it("never includes self in results", () => {
      const result = graph.related("A.md", 3);
      expect(result).not.toContain("A.md");
    });

    it("does not loop infinitely on a cycle (A ↔ B)", () => {
      // Add a back-link from B to A to create a cycle
      repo.upsertNote(makeNote("B.md", {
        links: [
          { raw: "[[C]]", target: "C", dstPath: "C.md", type: "wikilink" },
          { raw: "[[A]]", target: "A", dstPath: "A.md", type: "wikilink" },
        ],
      }));
      const graphCycle = new GraphService(repo);
      // Should terminate and return distinct, sorted results
      const result = graphCycle.related("A.md", 5);
      expect(result).not.toContain("A.md");
      // At minimum B must be reachable
      expect(result).toContain("B.md");
    });

    it("returns results in deterministic sorted order", () => {
      repo.upsertNote(makeNote("A.md", {
        links: [
          { raw: "[[B]]", target: "B", dstPath: "B.md", type: "wikilink" },
          { raw: "[[C]]", target: "C", dstPath: "C.md", type: "wikilink" },
        ],
      }));
      const g2 = new GraphService(repo);
      const result = g2.related("A.md", 1);
      expect(result).toEqual([...result].sort());
    });

    it("returns empty array for an isolated node", () => {
      expect(graph.related("D.md", 1)).toEqual([]);
    });

    it("returns empty array for depth=0", () => {
      expect(graph.related("A.md", 0)).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // FR-15: orphans — no resolved incoming AND no resolved outgoing
  // -------------------------------------------------------------------------

  describe("orphans (FR-15)", () => {
    it("includes isolated note D (no links at all)", () => {
      expect(graph.orphans()).toContain("D.md");
    });

    it("includes E (only broken outgoing, no backlinks) — broken link is not a real connection", () => {
      // Per design decision: a note with only broken outgoing links and no backlinks
      // is treated as an orphan because the broken link is not a real resolved connection.
      expect(graph.orphans()).toContain("E.md");
    });

    it("excludes A (has resolved outgoing to B)", () => {
      expect(graph.orphans()).not.toContain("A.md");
    });

    it("excludes B (has resolved incoming from A)", () => {
      expect(graph.orphans()).not.toContain("B.md");
    });

    it("excludes C (has resolved incoming from B)", () => {
      expect(graph.orphans()).not.toContain("C.md");
    });
  });

  // -------------------------------------------------------------------------
  // FR-16: brokenLinks
  // -------------------------------------------------------------------------

  describe("brokenLinks (FR-16)", () => {
    it("returns the broken link from E", () => {
      const broken = graph.brokenLinks();
      const eEntry = broken.find((b) => b.src === "E.md");
      expect(eEntry).toBeDefined();
      expect(eEntry!.dstRaw).toBe("[[missing]]");
    });

    it("does not include resolved links", () => {
      const broken = graph.brokenLinks();
      const withSrcA = broken.filter((b) => b.src === "A.md");
      expect(withSrcA).toHaveLength(0);
    });

    it("returns empty array when there are no broken links", () => {
      // fresh db with no broken links
      const db2 = makeDb();
      const repo2 = new IndexRepository(db2);
      repo2.upsertNote(makeNote("X.md", {
        links: [{ raw: "[[Y]]", target: "Y", dstPath: "Y.md", type: "wikilink" }],
      }));
      repo2.upsertNote(makeNote("Y.md"));
      const g2 = new GraphService(repo2);
      expect(g2.brokenLinks()).toEqual([]);
    });
  });
});
