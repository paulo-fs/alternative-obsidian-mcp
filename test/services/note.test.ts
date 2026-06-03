/**
 * TDD tests for NoteService (T035–T039).
 *
 * Uses a real temp vault on disk + in-memory SQLite DB + real instances of
 * IndexRepository, Indexer, LinkResolver, NoteService.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openDatabase } from "../../src/index/schema.js";
import { IndexRepository } from "../../src/index/repository.js";
import { Indexer } from "../../src/index/indexer.js";
import { LinkResolver } from "../../src/resolver/linkResolver.js";
import { NoteService } from "../../src/services/note.js";
import type Database from "better-sqlite3";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let vaultRoot: string;
let db: Database.Database;
let repo: IndexRepository;
let resolver: LinkResolver;
let indexer: Indexer;
let svc: NoteService;

function writeNote(relPath: string, content: string): void {
  const abs = path.join(vaultRoot, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function readNote(relPath: string): string {
  return fs.readFileSync(path.join(vaultRoot, relPath), "utf8");
}

function noteExists(relPath: string): boolean {
  return fs.existsSync(path.join(vaultRoot, relPath));
}

beforeEach(async () => {
  // Fresh temp vault per test
  vaultRoot = fs.mkdtempSync(path.join(os.tmpdir(), "note-svc-test-"));
  db = openDatabase(":memory:");
  repo = new IndexRepository(db);
  resolver = new LinkResolver(repo);
  indexer = new Indexer(repo, resolver, vaultRoot);
  svc = new NoteService(repo, indexer, resolver, vaultRoot);
});

afterEach(() => {
  db.close();
  fs.rmSync(vaultRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// read
// ---------------------------------------------------------------------------

describe("NoteService.read", () => {
  it("returns content, frontmatter, body, and resolved links", async () => {
    const content = `---
title: My Note
status: draft
---

Hello world. [[Target]]
`;
    writeNote("note.md", content);
    writeNote("Target.md", "# Target note");
    await indexer.buildFull();

    const result = svc.read("note.md");

    expect(result.path).toBe("note.md");
    expect(result.content).toBe(content);
    expect(result.frontmatter.title).toBe("My Note");
    expect(result.frontmatter.status).toBe("draft");
    expect(result.body).toContain("Hello world");
    expect(result.links).toHaveLength(1);
    expect(result.links[0].target).toBe("Target");
    expect(result.links[0].dstPath).toBe("Target.md");
    expect(result.links[0].embed).toBe(false);
  });

  it("sets dstPath=null for unresolved links (broken)", async () => {
    writeNote("src.md", "See [[GhostNote]]");
    await indexer.buildFull();

    const result = svc.read("src.md");
    expect(result.links[0].dstPath).toBeNull();
  });

  it("throws a clear error when note does not exist", () => {
    expect(() => svc.read("does-not-exist.md")).toThrow(/does-not-exist\.md/);
  });

  it("returns embed:true for embed links", async () => {
    writeNote("note.md", "![[Image.png]]");
    await indexer.buildFull();

    const result = svc.read("note.md");
    expect(result.links[0].embed).toBe(true);
  });

  it("returns heading and block on resolved link", async () => {
    writeNote("note.md", "See [[Target#Section]]");
    writeNote("Target.md", "# Section");
    await indexer.buildFull();

    const result = svc.read("note.md");
    expect(result.links[0].heading).toBe("Section");
    expect(result.links[0].dstPath).toBe("Target.md");
  });
});

// ---------------------------------------------------------------------------
// create
// ---------------------------------------------------------------------------

describe("NoteService.create", () => {
  it("writes the file and indexes it", async () => {
    await svc.create("new-note.md", "Hello!");
    expect(noteExists("new-note.md")).toBe(true);
    expect(readNote("new-note.md")).toBe("Hello!");
    // After create, note should be indexed
    expect(repo.getNote("new-note.md")).toBeDefined();
  });

  it("prepends frontmatter when provided", async () => {
    await svc.create("fm.md", "Body text", { title: "FM Note", status: "done" });
    const raw = readNote("fm.md");
    expect(raw).toContain("---");
    expect(raw).toContain("title: FM Note");
    expect(raw).toContain("status: done");
    expect(raw).toContain("Body text");
  });

  it("creates parent directories as needed", async () => {
    await svc.create("a/b/c/deep.md", "Deep!");
    expect(noteExists("a/b/c/deep.md")).toBe(true);
  });

  it("throws if file already exists", async () => {
    writeNote("exists.md", "already here");
    await expect(svc.create("exists.md", "overwrite")).rejects.toThrow(/already exists/i);
  });

  it("rejects path traversal (PathGuard)", async () => {
    await expect(svc.create("../../escape.md", "evil")).rejects.toThrow();
  });

  it("resolves inbound links after create (un-breaks backlinks)", async () => {
    // backlinker.md links to future.md before future.md exists
    writeNote("backlinker.md", "[[future]]");
    await indexer.buildFull();
    expect(repo.brokenLinks().some((b) => b.src === "backlinker.md")).toBe(true);

    // Create future.md — indexer.reindexIncremental should fix the link
    await svc.create("future.md", "I am the future");
    expect(repo.brokenLinks().some((b) => b.src === "backlinker.md")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// update
// ---------------------------------------------------------------------------

describe("NoteService.update", () => {
  it("patches frontmatter losslessly — comment and order preserved, body intact (AC-5)", async () => {
    const original = `---
# important comment
title: Old Title
status: draft
count: 5
---

Body paragraph unchanged.
`;
    writeNote("update-fm.md", original);
    await indexer.buildFull();

    await svc.update("update-fm.md", { frontmatter: { status: "done" } });

    const raw = readNote("update-fm.md");
    // Body must be byte-identical
    expect(raw).toContain("Body paragraph unchanged.");
    // Changed field
    expect(raw).toContain("status: done");
    // Other field preserved
    expect(raw).toContain("title: Old Title");
    expect(raw).toContain("count: 5");
    // Comment preserved (AC-5 lossless)
    expect(raw).toContain("# important comment");
  });

  it("replaces body while keeping frontmatter intact", async () => {
    const original = `---
title: Stable FM
---

Old body here.
`;
    writeNote("update-body.md", original);
    await indexer.buildFull();

    await svc.update("update-body.md", { body: "New body content.\n" });

    const raw = readNote("update-body.md");
    expect(raw).toContain("title: Stable FM");
    expect(raw).toContain("New body content.");
    expect(raw).not.toContain("Old body here.");
  });

  it("can update both frontmatter and body together", async () => {
    writeNote("both.md", `---
title: T
---

original body
`);
    await indexer.buildFull();

    await svc.update("both.md", {
      frontmatter: { title: "Updated" },
      body: "new body\n",
    });

    const raw = readNote("both.md");
    expect(raw).toContain("title: Updated");
    expect(raw).toContain("new body");
    expect(raw).not.toContain("original body");
  });

  it("throws if note does not exist", async () => {
    await expect(svc.update("ghost.md", { body: "x" })).rejects.toThrow(/ghost\.md/);
  });

  // F2/F3: body-only update on note with EMPTY frontmatter block ---\n---\n
  // The old regex (FRONTMATTER_RE) didn't match this form, causing the block to be dropped.
  it("F2/F3: body-only update on empty-frontmatter note keeps ---\\n---\\n block, replaces body", async () => {
    const original = "---\n---\nOld body here.";
    writeNote("empty-fm.md", original);
    await indexer.buildFull();

    await svc.update("empty-fm.md", { body: "New body.\n" });

    const raw = readNote("empty-fm.md");
    // The empty frontmatter fences must be preserved
    expect(raw).toContain("---\n---\n");
    // New body must be present
    expect(raw).toContain("New body.");
    // Old body must be gone
    expect(raw).not.toContain("Old body here.");
  });

  it("re-indexes note after update", async () => {
    writeNote("reindex.md", "[[BrokenTarget]]");
    await indexer.buildFull();
    expect(repo.brokenLinks().some((b) => b.src === "reindex.md")).toBe(true);

    // Update body to remove broken link
    await svc.update("reindex.md", { body: "No links here.\n" });
    expect(repo.brokenLinks().some((b) => b.src === "reindex.md")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// move
// ---------------------------------------------------------------------------

describe("NoteService.move", () => {
  it("renames the file on disk", async () => {
    writeNote("old.md", "content");
    await indexer.buildFull();

    await svc.move("old.md", "new.md");

    expect(noteExists("old.md")).toBe(false);
    expect(noteExists("new.md")).toBe(true);
  });

  it("rewrites bare [[X]] backlinks to new name", async () => {
    writeNote("X.md", "I am X");
    writeNote("linker.md", "See [[X]]");
    await indexer.buildFull();

    await svc.move("X.md", "NewX.md");

    const linkerContent = readNote("linker.md");
    expect(linkerContent).toContain("[[NewX]]");
    expect(linkerContent).not.toContain("[[X]]");
  });

  it("preserves alias in rewritten link [[X|alias]] → [[NewX|alias]]", async () => {
    writeNote("X.md", "I am X");
    writeNote("linker.md", "See [[X|My Alias]]");
    await indexer.buildFull();

    await svc.move("X.md", "NewX.md");

    const linkerContent = readNote("linker.md");
    expect(linkerContent).toContain("[[NewX|My Alias]]");
  });

  it("preserves heading in rewritten link [[X#Section]] → [[NewX#Section]]", async () => {
    writeNote("X.md", "# Section\nContent");
    writeNote("linker.md", "Go to [[X#Section]]");
    await indexer.buildFull();

    await svc.move("X.md", "NewX.md");

    const linkerContent = readNote("linker.md");
    expect(linkerContent).toContain("[[NewX#Section]]");
  });

  it("preserves block ref [[X#^blockid]] → [[NewX#^blockid]]", async () => {
    writeNote("X.md", "Content ^blockid");
    writeNote("linker.md", "See [[X#^blockid]]");
    await indexer.buildFull();

    await svc.move("X.md", "NewX.md");

    const linkerContent = readNote("linker.md");
    expect(linkerContent).toContain("[[NewX#^blockid]]");
  });

  it("preserves embed prefix ![[X]] → ![[NewX]]", async () => {
    writeNote("X.md", "Embed me");
    writeNote("linker.md", "![[X]]");
    await indexer.buildFull();

    await svc.move("X.md", "NewX.md");

    const linkerContent = readNote("linker.md");
    expect(linkerContent).toContain("![[NewX]]");
  });

  it("rewrites multiple backlinkers", async () => {
    writeNote("X.md", "I am X");
    writeNote("a.md", "[[X]] is here");
    writeNote("b.md", "Also see [[X]]");
    await indexer.buildFull();

    await svc.move("X.md", "NewX.md");

    expect(readNote("a.md")).toContain("[[NewX]]");
    expect(readNote("b.md")).toContain("[[NewX]]");
  });

  it("introduces no new broken links after move", async () => {
    writeNote("X.md", "I am X");
    writeNote("linker.md", "[[X]]");
    await indexer.buildFull();

    const brokenBefore = repo.brokenLinks().length;
    await svc.move("X.md", "NewX.md");
    const brokenAfter = repo.brokenLinks().length;

    expect(brokenAfter).toBe(brokenBefore);
  });

  it("creates parent directories for destination", async () => {
    writeNote("X.md", "Content");
    await indexer.buildFull();

    await svc.move("X.md", "sub/dir/X.md");

    expect(noteExists("sub/dir/X.md")).toBe(true);
  });

  // F6: combined anchor + alias — both must survive the rewrite
  it("F6: [[X#Section|My Alias]] → [[NewX#Section|My Alias]] (heading + alias preserved)", async () => {
    writeNote("X.md", "# Section\nContent");
    writeNote("linker.md", "See [[X#Section|My Alias]]");
    await indexer.buildFull();

    await svc.move("X.md", "NewX.md");

    const linkerContent = readNote("linker.md");
    expect(linkerContent).toContain("[[NewX#Section|My Alias]]");
    expect(linkerContent).not.toContain("[[X#Section|My Alias]]");
  });

  it("F6: [[X#^blk|A]] → [[NewX#^blk|A]] (block ref + alias preserved)", async () => {
    writeNote("X.md", "Content ^blk");
    writeNote("linker.md", "See [[X#^blk|A]]");
    await indexer.buildFull();

    await svc.move("X.md", "NewX.md");

    const linkerContent = readNote("linker.md");
    expect(linkerContent).toContain("[[NewX#^blk|A]]");
    expect(linkerContent).not.toContain("[[X#^blk|A]]");
  });

  it("throws if source does not exist", async () => {
    await expect(svc.move("ghost.md", "new.md")).rejects.toThrow(/ghost\.md/);
  });

  it("throws if destination already exists (collision)", async () => {
    writeNote("src.md", "source");
    writeNote("dst.md", "destination already here");
    await indexer.buildFull();

    await expect(svc.move("src.md", "dst.md")).rejects.toThrow(/already exists/i);
  });
});

// ---------------------------------------------------------------------------
// move rollback
// ---------------------------------------------------------------------------

describe("NoteService.move rollback", () => {
  it("restores all files when a backlinker write fails mid-move", async () => {
    writeNote("X.md", "I am X");
    writeNote("linker.md", "[[X]]");
    await indexer.buildFull();

    // Make linker.md read-only so the write during move fails
    const linkerAbs = path.join(vaultRoot, "linker.md");
    fs.chmodSync(linkerAbs, 0o444);

    let thrown: Error | null = null;
    try {
      await svc.move("X.md", "NewX.md");
    } catch (e) {
      thrown = e as Error;
    } finally {
      // Restore permissions regardless (cleanup)
      fs.chmodSync(linkerAbs, 0o644);
    }

    expect(thrown).not.toBeNull();

    // X.md must be restored (file moved back on rollback)
    expect(noteExists("X.md")).toBe(true);
    // NewX.md must not exist (rolled back)
    expect(noteExists("NewX.md")).toBe(false);
    // linker.md must still have original content
    expect(readNote("linker.md")).toContain("[[X]]");
  });

  // F4: rollback with TWO backlinkers — first is successfully rewritten, second fails.
  // The restore loop must undo the first backlinker's changes.
  it("F4: restores FIRST backlinker when SECOND backlinker write fails mid-move", async () => {
    writeNote("X.md", "I am X");
    // alpha.md comes first alphabetically (processed first in backlinks list)
    writeNote("alpha.md", "[[X]] from alpha");
    writeNote("zeta.md", "[[X]] from zeta");
    await indexer.buildFull();

    // Make zeta.md read-only so the SECOND write fails (after alpha.md was rewritten)
    const zetaAbs = path.join(vaultRoot, "zeta.md");
    fs.chmodSync(zetaAbs, 0o444);

    let thrown: Error | null = null;
    try {
      await svc.move("X.md", "NewX.md");
    } catch (e) {
      thrown = e as Error;
    } finally {
      fs.chmodSync(zetaAbs, 0o644);
    }

    // Error must propagate
    expect(thrown).not.toBeNull();

    // X.md must be restored (renamed back)
    expect(noteExists("X.md")).toBe(true);
    expect(noteExists("NewX.md")).toBe(false);

    // alpha.md was successfully rewritten BEFORE zeta.md failed;
    // the catch-block restore loop must have written the original back.
    expect(readNote("alpha.md")).toContain("[[X]]");
    expect(readNote("alpha.md")).not.toContain("[[NewX]]");

    // zeta.md was never written (failed); its original content must be intact.
    expect(readNote("zeta.md")).toContain("[[X]]");
  });
});

// ---------------------------------------------------------------------------
// delete
// ---------------------------------------------------------------------------

describe("NoteService.delete", () => {
  it("removes the file from disk", async () => {
    writeNote("del.md", "delete me");
    await indexer.buildFull();

    await svc.delete("del.md");

    expect(noteExists("del.md")).toBe(false);
  });

  it("removes the note from the index", async () => {
    writeNote("del.md", "to be gone");
    await indexer.buildFull();

    await svc.delete("del.md");

    expect(repo.getNote("del.md")).toBeUndefined();
  });

  it("causes inbound links to become broken after delete", async () => {
    writeNote("target.md", "I exist");
    writeNote("src.md", "[[target]]");
    await indexer.buildFull();

    // Before delete: link is resolved
    expect(repo.brokenLinks().some((b) => b.src === "src.md")).toBe(false);

    await svc.delete("target.md");

    // After delete: link must be broken
    expect(repo.brokenLinks().some((b) => b.src === "src.md")).toBe(true);
  });

  it("throws if note does not exist", async () => {
    await expect(svc.delete("ghost.md")).rejects.toThrow(/ghost\.md/);
  });
});
