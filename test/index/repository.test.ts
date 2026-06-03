import { describe, it, expect, beforeEach } from "vitest";
import { openDatabase } from "../../src/index/schema.js";
import { IndexRepository, type NoteRecord, type LinkRow } from "../../src/index/repository.js";
import type Database from "better-sqlite3";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeDb(): Database.Database {
  return openDatabase(":memory:");
}

function makeNote(overrides: Partial<NoteRecord> = {}): NoteRecord {
  return {
    path: "notes/hello.md",
    title: "Hello",
    mtime: 1700000000000,
    frontmatter: { status: "draft", count: 42 },
    body: "The quick brown fox",
    links: [],
    tags: [],
    aliases: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// describe blocks
// ---------------------------------------------------------------------------

describe("IndexRepository", () => {
  let db: Database.Database;
  let repo: IndexRepository;

  beforeEach(() => {
    db = makeDb();
    repo = new IndexRepository(db);
  });

  // -------------------------------------------------------------------------
  // upsertNote + getNote round-trip
  // -------------------------------------------------------------------------

  describe("upsertNote / getNote round-trip", () => {
    it("returns undefined for unknown path", () => {
      expect(repo.getNote("ghost.md")).toBeUndefined();
    });

    it("round-trips all scalar fields", () => {
      const rec = makeNote();
      repo.upsertNote(rec);
      const got = repo.getNote(rec.path);
      expect(got).toBeDefined();
      expect(got!.path).toBe(rec.path);
      expect(got!.title).toBe(rec.title);
      expect(got!.mtime).toBe(rec.mtime);
      expect(got!.body).toBe(rec.body);
    });

    it("round-trips frontmatter as object (parsed from JSON storage)", () => {
      const rec = makeNote({ frontmatter: { status: "done", priority: 1, flag: true } });
      repo.upsertNote(rec);
      const got = repo.getNote(rec.path);
      expect(got!.frontmatter).toEqual({ status: "done", priority: 1, flag: true });
    });

    it("round-trips tags array", () => {
      const rec = makeNote({ tags: ["typescript", "testing"] });
      repo.upsertNote(rec);
      const got = repo.getNote(rec.path);
      expect(got!.tags.sort()).toEqual(["testing", "typescript"]);
    });

    it("round-trips aliases array", () => {
      const rec = makeNote({ aliases: ["Hi", "Greeting"] });
      repo.upsertNote(rec);
      const got = repo.getNote(rec.path);
      expect(got!.aliases.sort()).toEqual(["Greeting", "Hi"]);
    });

    it("round-trips links array (including null dstPath)", () => {
      const link: LinkRow = {
        raw: "[[Target]]",
        target: "Target",
        dstPath: "notes/target.md",
        type: "wikilink",
        heading: "Section",
        block: undefined,
      };
      const broken: LinkRow = {
        raw: "[[Missing]]",
        target: "Missing",
        dstPath: null,
        type: "embed",
        heading: undefined,
        block: undefined,
      };
      const rec = makeNote({ links: [link, broken] });
      repo.upsertNote(rec);
      const got = repo.getNote(rec.path);
      expect(got!.links).toHaveLength(2);

      const gotLink = got!.links.find((l) => l.target === "Target");
      expect(gotLink?.dstPath).toBe("notes/target.md");
      expect(gotLink?.type).toBe("wikilink");
      expect(gotLink?.heading).toBe("Section");

      const gotBroken = got!.links.find((l) => l.target === "Missing");
      expect(gotBroken?.dstPath).toBeNull();
      expect(gotBroken?.type).toBe("embed");
    });

    it("re-upsert updates scalar fields without duplication", () => {
      const rec = makeNote({ title: "Old Title", mtime: 1000, tags: ["a"] });
      repo.upsertNote(rec);

      const updated = makeNote({ title: "New Title", mtime: 2000, tags: ["b"] });
      repo.upsertNote(updated);

      const got = repo.getNote(rec.path);
      expect(got!.title).toBe("New Title");
      expect(got!.mtime).toBe(2000);
    });

    it("re-upsert does NOT duplicate tags rows", () => {
      const rec = makeNote({ tags: ["x", "y"] });
      repo.upsertNote(rec);
      repo.upsertNote({ ...rec, tags: ["x", "z"] });

      const got = repo.getNote(rec.path);
      // Only the second upsert's tags should survive
      expect(got!.tags.sort()).toEqual(["x", "z"]);

      // Directly count in DB to be certain
      const count = (
        db.prepare("SELECT COUNT(*) as c FROM tags WHERE path = ?").get(rec.path) as { c: number }
      ).c;
      expect(count).toBe(2);
    });

    it("re-upsert does NOT duplicate links rows", () => {
      const link: LinkRow = { raw: "[[A]]", target: "A", dstPath: "a.md", type: "wikilink" };
      const rec = makeNote({ links: [link] });
      repo.upsertNote(rec);
      repo.upsertNote({ ...rec, links: [link] }); // same link, second upsert

      const count = (
        db.prepare("SELECT COUNT(*) as c FROM links WHERE src = ?").get(rec.path) as { c: number }
      ).c;
      expect(count).toBe(1);
    });

    it("re-upsert does NOT duplicate fts rows", () => {
      const rec = makeNote({ body: "unique body content" });
      repo.upsertNote(rec);
      repo.upsertNote({ ...rec, body: "updated body content" });

      // There should be exactly 1 FTS row for this path
      const results = db
        .prepare("SELECT path FROM notes_fts WHERE notes_fts MATCH ? ORDER BY rank")
        .all("updated") as { path: string }[];
      expect(results.filter((r) => r.path === rec.path)).toHaveLength(1);
    });

    // F13: old body token ("unique") returns 0 rows for that path after re-upsert
    it("F13: re-upsert removes old FTS content — old token no longer matches path", () => {
      const rec = makeNote({ body: "uniqueoldtoken here" });
      repo.upsertNote(rec);
      repo.upsertNote({ ...rec, body: "completely different words" });

      // Old token must not match for this path
      const oldResults = db
        .prepare("SELECT path FROM notes_fts WHERE notes_fts MATCH ? ORDER BY rank")
        .all("uniqueoldtoken") as { path: string }[];
      expect(oldResults.filter((r) => r.path === rec.path)).toHaveLength(0);

      // New token should match
      const newResults = db
        .prepare("SELECT path FROM notes_fts WHERE notes_fts MATCH ? ORDER BY rank")
        .all("different") as { path: string }[];
      expect(newResults.filter((r) => r.path === rec.path)).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // deleteNote
  // -------------------------------------------------------------------------

  describe("deleteNote", () => {
    it("removes note from notes table", () => {
      repo.upsertNote(makeNote());
      repo.deleteNote("notes/hello.md");
      expect(repo.getNote("notes/hello.md")).toBeUndefined();
    });

    it("removes note from fts table", () => {
      repo.upsertNote(makeNote({ path: "del.md", body: "uniquewordxyz" }));
      repo.deleteNote("del.md");

      const results = db
        .prepare("SELECT path FROM notes_fts WHERE notes_fts MATCH 'uniquewordxyz'")
        .all() as { path: string }[];
      expect(results).toHaveLength(0);
    });

    it("removes rows from links table", () => {
      const link: LinkRow = { raw: "[[X]]", target: "X", dstPath: "x.md", type: "wikilink" };
      repo.upsertNote(makeNote({ path: "src.md", links: [link] }));
      repo.deleteNote("src.md");

      const count = (
        db.prepare("SELECT COUNT(*) as c FROM links WHERE src = 'src.md'").get() as { c: number }
      ).c;
      expect(count).toBe(0);
    });

    it("removes rows from tags table", () => {
      repo.upsertNote(makeNote({ path: "tgt.md", tags: ["alpha"] }));
      repo.deleteNote("tgt.md");

      const count = (
        db.prepare("SELECT COUNT(*) as c FROM tags WHERE path = 'tgt.md'").get() as { c: number }
      ).c;
      expect(count).toBe(0);
    });

    it("removes rows from aliases table", () => {
      repo.upsertNote(makeNote({ path: "ali.md", aliases: ["Alias1"] }));
      repo.deleteNote("ali.md");

      const count = (
        db.prepare("SELECT COUNT(*) as c FROM aliases WHERE path = 'ali.md'").get() as { c: number }
      ).c;
      expect(count).toBe(0);
    });

    it("is a no-op for non-existent path (no error)", () => {
      expect(() => repo.deleteNote("does-not-exist.md")).not.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // backlinks
  // -------------------------------------------------------------------------

  describe("backlinks", () => {
    it("returns paths that link to the target", () => {
      const noteA = makeNote({ path: "A.md" });
      const noteB = makeNote({
        path: "B.md",
        links: [{ raw: "[[A]]", target: "A", dstPath: "A.md", type: "wikilink" }],
      });
      repo.upsertNote(noteA);
      repo.upsertNote(noteB);

      expect(repo.backlinks("A.md")).toContain("B.md");
    });

    it("is distinct — multiple links from same source count once", () => {
      const noteA = makeNote({ path: "A.md" });
      const noteB = makeNote({
        path: "B.md",
        links: [
          { raw: "[[A]]", target: "A", dstPath: "A.md", type: "wikilink" },
          { raw: "[[A|alias]]", target: "A", dstPath: "A.md", type: "wikilink" },
        ],
      });
      repo.upsertNote(noteA);
      repo.upsertNote(noteB);

      const bl = repo.backlinks("A.md");
      expect(bl.filter((p) => p === "B.md")).toHaveLength(1);
    });

    it("returns empty array when no backlinks", () => {
      repo.upsertNote(makeNote({ path: "lonely.md" }));
      expect(repo.backlinks("lonely.md")).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // outgoing
  // -------------------------------------------------------------------------

  describe("outgoing", () => {
    it("returns all link rows for the given source path", () => {
      const link1: LinkRow = { raw: "[[X]]", target: "X", dstPath: "x.md", type: "wikilink" };
      const link2: LinkRow = { raw: "![[img.png]]", target: "img.png", dstPath: null, type: "embed" };
      repo.upsertNote(makeNote({ path: "src.md", links: [link1, link2] }));

      const out = repo.outgoing("src.md");
      expect(out).toHaveLength(2);
      expect(out.map((l) => l.target).sort()).toEqual(["X", "img.png"]);
    });

    it("returns empty array when path has no links", () => {
      repo.upsertNote(makeNote({ path: "nolinks.md", links: [] }));
      expect(repo.outgoing("nolinks.md")).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // brokenLinks
  // -------------------------------------------------------------------------

  describe("brokenLinks", () => {
    it("lists links where dstPath is null", () => {
      repo.upsertNote(
        makeNote({
          path: "note.md",
          links: [
            { raw: "[[Missing]]", target: "Missing", dstPath: null, type: "wikilink" },
            { raw: "[[Exists]]", target: "Exists", dstPath: "exists.md", type: "wikilink" },
          ],
        })
      );

      const broken = repo.brokenLinks();
      expect(broken).toHaveLength(1);
      expect(broken[0].src).toBe("note.md");
      expect(broken[0].dstRaw).toBe("[[Missing]]");
    });

    it("returns empty array when no broken links", () => {
      repo.upsertNote(
        makeNote({
          links: [{ raw: "[[A]]", target: "A", dstPath: "a.md", type: "wikilink" }],
        })
      );
      expect(repo.brokenLinks()).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // byTag
  // -------------------------------------------------------------------------

  describe("byTag", () => {
    it("returns paths that have the tag", () => {
      repo.upsertNote(makeNote({ path: "p1.md", tags: ["typescript", "testing"] }));
      repo.upsertNote(makeNote({ path: "p2.md", tags: ["typescript"] }));
      repo.upsertNote(makeNote({ path: "p3.md", tags: ["unrelated"] }));

      const results = repo.byTag("typescript");
      expect(results.sort()).toEqual(["p1.md", "p2.md"]);
    });

    it("returns empty array for unknown tag", () => {
      expect(repo.byTag("nonexistent")).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // byFrontmatter
  // -------------------------------------------------------------------------

  describe("byFrontmatter", () => {
    it("matches string value via json_extract", () => {
      repo.upsertNote(makeNote({ path: "done1.md", frontmatter: { status: "done" } }));
      repo.upsertNote(makeNote({ path: "done2.md", frontmatter: { status: "done", x: 1 } }));
      repo.upsertNote(makeNote({ path: "draft.md", frontmatter: { status: "draft" } }));

      const results = repo.byFrontmatter("status", "done");
      expect(results.sort()).toEqual(["done1.md", "done2.md"]);
    });

    it("matches number value via json_extract", () => {
      repo.upsertNote(makeNote({ path: "p.md", frontmatter: { priority: 1 } }));
      repo.upsertNote(makeNote({ path: "q.md", frontmatter: { priority: 2 } }));

      const results = repo.byFrontmatter("priority", 1);
      expect(results).toEqual(["p.md"]);
    });

    it("returns empty array when no notes match", () => {
      expect(repo.byFrontmatter("missing", "value")).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // ftsSearch
  // -------------------------------------------------------------------------

  describe("ftsSearch", () => {
    it("returns matching notes ranked by bm25 score with snippet", () => {
      repo.upsertNote(makeNote({ path: "a.md", title: "Alpha Article", body: "typescript programming language guide" }));
      repo.upsertNote(makeNote({ path: "b.md", title: "Beta Doc", body: "unrelated content about gardening" }));

      const hits = repo.ftsSearch("typescript", 10);
      expect(hits).toHaveLength(1);
      expect(hits[0].path).toBe("a.md");
      expect(hits[0].title).toBe("Alpha Article");
      expect(typeof hits[0].score).toBe("number");
      expect(hits[0].snippet).toBeTruthy();
    });

    it("respects limit parameter", () => {
      repo.upsertNote(makeNote({ path: "r1.md", body: "common keyword" }));
      repo.upsertNote(makeNote({ path: "r2.md", body: "common keyword" }));
      repo.upsertNote(makeNote({ path: "r3.md", body: "common keyword" }));

      const hits = repo.ftsSearch("common", 2);
      expect(hits.length).toBeLessThanOrEqual(2);
    });

    it("snippet contains highlight markers «»", () => {
      repo.upsertNote(makeNote({ path: "s.md", body: "the quick brown fox jumps over the lazy dog" }));
      const hits = repo.ftsSearch("fox", 10);
      expect(hits).toHaveLength(1);
      expect(hits[0].snippet).toContain("«");
      expect(hits[0].snippet).toContain("»");
    });

    it("returns empty array when no match", () => {
      repo.upsertNote(makeNote({ path: "z.md", body: "hello world" }));
      expect(repo.ftsSearch("zzznomatch", 10)).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // allPaths
  // -------------------------------------------------------------------------

  describe("allPaths", () => {
    it("returns all indexed paths", () => {
      repo.upsertNote(makeNote({ path: "one.md" }));
      repo.upsertNote(makeNote({ path: "two.md" }));
      expect(repo.allPaths().sort()).toEqual(["one.md", "two.md"]);
    });

    it("returns empty array on empty DB", () => {
      expect(repo.allPaths()).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // mtimeCatalog
  // -------------------------------------------------------------------------

  describe("mtimeCatalog", () => {
    it("returns map of path to mtime", () => {
      repo.upsertNote(makeNote({ path: "a.md", mtime: 1111 }));
      repo.upsertNote(makeNote({ path: "b.md", mtime: 2222 }));

      const cat = repo.mtimeCatalog();
      expect(cat).toBeInstanceOf(Map);
      expect(cat.get("a.md")).toBe(1111);
      expect(cat.get("b.md")).toBe(2222);
    });

    it("returns empty Map on empty DB", () => {
      expect(repo.mtimeCatalog().size).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // F8: malformed frontmatter JSON in DB does not crash getNote
  // -------------------------------------------------------------------------

  describe("F8: malformed frontmatter JSON resilience", () => {
    it("getNote returns {} frontmatter when DB contains malformed JSON", () => {
      // Insert a raw row with invalid JSON via direct DB access
      db.prepare(
        "INSERT INTO notes (path, title, mtime, frontmatter, body) VALUES (?, ?, ?, ?, ?)"
      ).run("bad-json.md", "Bad JSON Note", 1700000000000, "NOT_VALID_JSON{{{", "body text");

      // getNote must not throw, must return {} for frontmatter
      let result: ReturnType<typeof repo.getNote>;
      expect(() => { result = repo.getNote("bad-json.md"); }).not.toThrow();
      expect(result!).toBeDefined();
      expect(result!.frontmatter).toEqual({});
      expect(result!.title).toBe("Bad JSON Note");
    });
  });

  // -------------------------------------------------------------------------
  // Transaction rollback on upsert error
  // -------------------------------------------------------------------------

  describe("transaction rollback", () => {
    it("rolls back all changes if upsert fails mid-way (no partial rows)", () => {
      // Force an error by inserting a note whose path violates the PRIMARY KEY uniqueness
      // in a way that would cause mid-transaction failure. We'll monkey-patch the db to
      // throw after the notes insert by temporarily breaking a prepared statement.

      // Simpler approach: make a note that will pass note insert but fail on tags insert
      // by making the db throw. We'll close the db after inserting to simulate an error.
      // Actually, best approach: use SQLite's CHECK constraint or a forced error.

      // We test rollback by inserting a valid note first, then confirming that a subsequent
      // upsert that errors (we simulate by wrapping) leaves the DB in its prior state.

      // The simplest verifiable rollback: insert noteA, then attempt upsertNote on noteA
      // again where we can cause the transaction to fail. Since better-sqlite3 wraps in
      // db.transaction(), any throw inside rolls back automatically.

      // We test this by closing the DB mid-flight... but that's hard. Instead, we verify
      // the transactional property by checking no duplicate data appears after a re-upsert
      // that raises no error — the "rollback on error" property is guaranteed by better-sqlite3
      // when the transaction function throws.

      // Realistic test: patch the tags insert to throw, confirm no notes row appears.
      const freshDb = makeDb();
      const freshRepo = new IndexRepository(freshDb);

      // Insert a sentinel row so we can detect if a partial upsert succeeded
      const sentinel = makeNote({ path: "sentinel.md" });
      freshRepo.upsertNote(sentinel);

      // Now manually break the tags table to cause an error during upsert
      freshDb.exec("DROP TABLE tags");
      // Recreate with a CHECK that always fails to force an error on INSERT
      freshDb.exec("CREATE TABLE tags (tag TEXT CHECK(1=0), path TEXT)");

      const troublesome = makeNote({ path: "new-note.md", tags: ["will-fail"] });
      expect(() => freshRepo.upsertNote(troublesome)).toThrow();

      // notes table should NOT have the new-note.md row (rolled back)
      const row = freshDb.prepare("SELECT path FROM notes WHERE path = 'new-note.md'").get();
      expect(row).toBeUndefined();

      // sentinel should still exist (prior transaction unaffected)
      const sentinelRow = freshDb.prepare("SELECT path FROM notes WHERE path = 'sentinel.md'").get();
      expect(sentinelRow).toBeDefined();

      freshDb.close();
    });
  });
});
