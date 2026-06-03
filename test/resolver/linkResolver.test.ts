import { describe, it, expect, beforeEach } from "vitest";
import { openDatabase } from "../../src/index/schema.js";
import { IndexRepository } from "../../src/index/repository.js";
import { LinkResolver } from "../../src/resolver/linkResolver.js";
import type Database from "better-sqlite3";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeDb(): Database.Database {
  return openDatabase(":memory:");
}

function upsert(repo: IndexRepository, path: string, aliases: string[] = []): void {
  repo.upsertNote({
    path,
    title: path,
    mtime: 1000,
    frontmatter: {},
    body: "",
    links: [],
    tags: [],
    aliases,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("LinkResolver", () => {
  let db: Database.Database;
  let repo: IndexRepository;
  let resolver: LinkResolver;

  beforeEach(() => {
    db = makeDb();
    repo = new IndexRepository(db);
    resolver = new LinkResolver(repo);
  });

  // -------------------------------------------------------------------------
  // Unique bare name
  // -------------------------------------------------------------------------

  it("resolves a unique bare name to its path", () => {
    upsert(repo, "notes/hello.md");
    resolver.refresh();
    expect(resolver.resolve("hello", "other/from.md")).toBe("notes/hello.md");
  });

  // -------------------------------------------------------------------------
  // Path form (with slash)
  // -------------------------------------------------------------------------

  it("resolves a target with folder prefix (path form)", () => {
    upsert(repo, "folder/note.md");
    resolver.refresh();
    expect(resolver.resolve("folder/note", "other/from.md")).toBe("folder/note.md");
  });

  it("resolves path form with .md extension present in target", () => {
    upsert(repo, "folder/note.md");
    resolver.refresh();
    expect(resolver.resolve("folder/note.md", "other/from.md")).toBe("folder/note.md");
  });

  // -------------------------------------------------------------------------
  // Case-insensitive
  // -------------------------------------------------------------------------

  it("resolves case-insensitively for bare names", () => {
    upsert(repo, "Notes/Hello.md");
    resolver.refresh();
    expect(resolver.resolve("hello", "other/from.md")).toBe("Notes/Hello.md");
    expect(resolver.resolve("HELLO", "other/from.md")).toBe("Notes/Hello.md");
  });

  it("resolves case-insensitively for path form", () => {
    upsert(repo, "Folder/MyNote.md");
    resolver.refresh();
    expect(resolver.resolve("folder/mynote", "other/from.md")).toBe("Folder/MyNote.md");
  });

  // -------------------------------------------------------------------------
  // .md extension in target is tolerated
  // -------------------------------------------------------------------------

  it("tolerates .md suffix in bare-name target", () => {
    upsert(repo, "notes/guide.md");
    resolver.refresh();
    expect(resolver.resolve("guide.md", "other/from.md")).toBe("notes/guide.md");
  });

  // -------------------------------------------------------------------------
  // Duplicate basenames — disambiguation
  // -------------------------------------------------------------------------

  it("prefers note in same folder as fromPath when duplicate basenames exist", () => {
    upsert(repo, "a/note.md");
    upsert(repo, "b/note.md");
    resolver.refresh();
    // fromPath is in 'b/', so 'b/note.md' wins
    expect(resolver.resolve("note", "b/from.md")).toBe("b/note.md");
    // fromPath is in 'a/', so 'a/note.md' wins
    expect(resolver.resolve("note", "a/from.md")).toBe("a/note.md");
  });

  it("picks shortest path when no candidate is in same folder", () => {
    upsert(repo, "deep/nested/folder/note.md");
    upsert(repo, "shallow/note.md");
    resolver.refresh();
    expect(resolver.resolve("note", "other/from.md")).toBe("shallow/note.md");
  });

  it("uses lexicographic order as deterministic tie-break for equal-length paths", () => {
    upsert(repo, "b/note.md");
    upsert(repo, "a/note.md");
    resolver.refresh();
    // 'a/note.md' < 'b/note.md' lexicographically
    expect(resolver.resolve("note", "other/from.md")).toBe("a/note.md");
  });

  // -------------------------------------------------------------------------
  // Aliases
  // -------------------------------------------------------------------------

  it("resolves an alias to the aliased note's path", () => {
    upsert(repo, "notes/meeting.md", ["Meeting Notes", "mtg"]);
    resolver.refresh();
    expect(resolver.resolve("Meeting Notes", "other/from.md")).toBe("notes/meeting.md");
    expect(resolver.resolve("mtg", "other/from.md")).toBe("notes/meeting.md");
  });

  it("alias lookup is case-insensitive", () => {
    upsert(repo, "notes/topic.md", ["Overview"]);
    resolver.refresh();
    expect(resolver.resolve("overview", "other/from.md")).toBe("notes/topic.md");
    expect(resolver.resolve("OVERVIEW", "other/from.md")).toBe("notes/topic.md");
  });

  it("bare name match takes precedence over alias match", () => {
    upsert(repo, "notes/real.md");
    upsert(repo, "notes/aliased.md", ["real"]);
    resolver.refresh();
    // 'real' matches 'notes/real.md' by name; alias should not override
    expect(resolver.resolve("real", "other/from.md")).toBe("notes/real.md");
  });

  // -------------------------------------------------------------------------
  // Unresolved → null
  // -------------------------------------------------------------------------

  it("returns null for a target that does not exist", () => {
    upsert(repo, "notes/existing.md");
    resolver.refresh();
    expect(resolver.resolve("nonexistent", "other/from.md")).toBeNull();
  });

  it("returns null for a path-form target that does not exist", () => {
    resolver.refresh();
    expect(resolver.resolve("folder/ghost", "other/from.md")).toBeNull();
  });

  // -------------------------------------------------------------------------
  // refresh() picks up newly upserted notes
  // -------------------------------------------------------------------------

  it("picks up a newly upserted note after refresh()", () => {
    resolver.refresh(); // empty index
    expect(resolver.resolve("new-note", "from.md")).toBeNull();

    upsert(repo, "notes/new-note.md");
    resolver.refresh();
    expect(resolver.resolve("new-note", "from.md")).toBe("notes/new-note.md");
  });

  it("picks up a newly upserted alias after refresh()", () => {
    resolver.refresh();
    upsert(repo, "notes/alpha.md", ["beta"]);
    resolver.refresh();
    expect(resolver.resolve("beta", "from.md")).toBe("notes/alpha.md");
  });
});

// ---------------------------------------------------------------------------
// IndexRepository.allAliases()
// ---------------------------------------------------------------------------

describe("IndexRepository.allAliases", () => {
  it("returns empty array when no aliases exist", () => {
    const db = makeDb();
    const repo = new IndexRepository(db);
    expect(repo.allAliases()).toEqual([]);
  });

  it("returns all alias rows across multiple notes", () => {
    const db = makeDb();
    const repo = new IndexRepository(db);
    upsert(repo, "a.md", ["alias1", "alias2"]);
    upsert(repo, "b.md", ["alias3"]);

    const all = repo.allAliases();
    expect(all).toHaveLength(3);
    expect(all).toContainEqual({ alias: "alias1", path: "a.md" });
    expect(all).toContainEqual({ alias: "alias2", path: "a.md" });
    expect(all).toContainEqual({ alias: "alias3", path: "b.md" });
  });

  it("updates correctly after re-upsert", () => {
    const db = makeDb();
    const repo = new IndexRepository(db);
    upsert(repo, "a.md", ["old"]);
    upsert(repo, "a.md", ["new"]);
    const all = repo.allAliases();
    expect(all).toHaveLength(1);
    expect(all[0]).toEqual({ alias: "new", path: "a.md" });
  });
});
