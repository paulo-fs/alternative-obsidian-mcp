import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openDatabase } from "../../src/index/schema.js";
import { IndexRepository } from "../../src/index/repository.js";
import { LinkResolver } from "../../src/resolver/linkResolver.js";
import { Indexer } from "../../src/index/indexer.js";
import type Database from "better-sqlite3";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTempVault(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "indexer-test-"));
}

function writeNote(vaultRoot: string, relPath: string, content: string): void {
  const abs = path.join(vaultRoot, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function makeComponents(vaultRoot: string): {
  db: Database.Database;
  repo: IndexRepository;
  resolver: LinkResolver;
  indexer: Indexer;
} {
  const db = openDatabase(":memory:");
  const repo = new IndexRepository(db);
  const resolver = new LinkResolver(repo);
  const indexer = new Indexer(repo, resolver, vaultRoot);
  return { db, repo, resolver, indexer };
}

// ---------------------------------------------------------------------------
// Fixture content helpers
// ---------------------------------------------------------------------------

function noteWithFrontmatter(opts: {
  title?: string;
  tags?: string[];
  aliases?: string | string[];
  links?: string[];
  extra?: string;
}): string {
  const lines: string[] = ["---"];
  if (opts.title) lines.push(`title: "${opts.title}"`);
  if (opts.tags) lines.push(`tags: [${opts.tags.map((t) => `"${t}"`).join(", ")}]`);
  if (opts.aliases !== undefined) {
    if (Array.isArray(opts.aliases)) {
      lines.push(`aliases: [${opts.aliases.map((a) => `"${a}"`).join(", ")}]`);
    } else {
      lines.push(`aliases: "${opts.aliases}"`);
    }
  }
  lines.push("---");
  if (opts.links) {
    for (const l of opts.links) {
      lines.push(`See ${l}`);
    }
  }
  if (opts.extra) lines.push(opts.extra);
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// describe: indexNote
// ---------------------------------------------------------------------------

describe("Indexer.indexNote", () => {
  let vaultRoot: string;

  beforeEach(() => {
    vaultRoot = makeTempVault();
  });

  afterEach(() => {
    fs.rmSync(vaultRoot, { recursive: true, force: true });
  });

  it("parses frontmatter title and stores it", () => {
    writeNote(vaultRoot, "Hello.md", noteWithFrontmatter({ title: "My Title" }));
    const { repo, indexer } = makeComponents(vaultRoot);
    indexer.indexNote("Hello.md");

    const note = repo.getNote("Hello.md");
    expect(note).toBeDefined();
    expect(note!.title).toBe("My Title");
  });

  it("derives title from basename when frontmatter.title absent", () => {
    writeNote(vaultRoot, "SomeNote.md", "# Just a body\nno frontmatter");
    const { repo, indexer } = makeComponents(vaultRoot);
    indexer.indexNote("SomeNote.md");

    const note = repo.getNote("SomeNote.md");
    expect(note!.title).toBe("SomeNote");
  });

  it("derives title from basename when frontmatter.title is non-string", () => {
    writeNote(vaultRoot, "WeirdTitle.md", "---\ntitle: 42\n---\nbody");
    const { repo, indexer } = makeComponents(vaultRoot);
    indexer.indexNote("WeirdTitle.md");

    const note = repo.getNote("WeirdTitle.md");
    expect(note!.title).toBe("WeirdTitle");
  });

  it("stores mtime as Math.floor(fs.statSync.mtimeMs)", () => {
    writeNote(vaultRoot, "Mtime.md", "body");
    const { repo, indexer } = makeComponents(vaultRoot);
    const absPath = path.join(vaultRoot, "Mtime.md");
    const expected = Math.floor(fs.statSync(absPath).mtimeMs);

    indexer.indexNote("Mtime.md");

    const note = repo.getNote("Mtime.md");
    expect(note!.mtime).toBe(expected);
  });

  it("extracts tags from body and frontmatter", () => {
    const content = noteWithFrontmatter({ tags: ["alpha"] }) + "\n#inline-tag word";
    writeNote(vaultRoot, "Tagged.md", content);
    const { repo, indexer } = makeComponents(vaultRoot);
    indexer.indexNote("Tagged.md");

    const note = repo.getNote("Tagged.md");
    expect(note!.tags).toContain("alpha");
    expect(note!.tags).toContain("inline-tag");
  });

  it("indexes links with dstPath=null (pre-resolve)", () => {
    writeNote(vaultRoot, "Linker.md", noteWithFrontmatter({ links: ["[[Target]]"] }));
    const { repo, indexer } = makeComponents(vaultRoot);
    indexer.indexNote("Linker.md");

    const note = repo.getNote("Linker.md");
    expect(note!.links).toHaveLength(1);
    expect(note!.links[0]!.target).toBe("Target");
    expect(note!.links[0]!.dstPath).toBeNull();
    expect(note!.links[0]!.type).toBe("wikilink");
  });

  it("indexes embed links with type=embed", () => {
    writeNote(vaultRoot, "Embed.md", "![[Image.png]]");
    const { repo, indexer } = makeComponents(vaultRoot);
    indexer.indexNote("Embed.md");

    const note = repo.getNote("Embed.md");
    expect(note!.links[0]!.type).toBe("embed");
  });

  it("extracts aliases as array from string frontmatter field", () => {
    writeNote(vaultRoot, "AliasStr.md", noteWithFrontmatter({ aliases: "MyAlias" }));
    const { repo, indexer } = makeComponents(vaultRoot);
    indexer.indexNote("AliasStr.md");

    const note = repo.getNote("AliasStr.md");
    expect(note!.aliases).toEqual(["MyAlias"]);
  });

  it("extracts aliases as array from array frontmatter field", () => {
    writeNote(vaultRoot, "AliasArr.md", noteWithFrontmatter({ aliases: ["Alias1", "Alias2"] }));
    const { repo, indexer } = makeComponents(vaultRoot);
    indexer.indexNote("AliasArr.md");

    const note = repo.getNote("AliasArr.md");
    expect(note!.aliases.sort()).toEqual(["Alias1", "Alias2"]);
  });

  it("uses forward-slash path separator in vault-relative path", () => {
    writeNote(vaultRoot, "sub/Note.md", "body");
    const { repo, indexer } = makeComponents(vaultRoot);
    indexer.indexNote("sub/Note.md");

    const note = repo.getNote("sub/Note.md");
    expect(note).toBeDefined();
    expect(note!.path).toBe("sub/Note.md");
  });

  it("links preserve heading and block from wikilink syntax", () => {
    writeNote(vaultRoot, "Links.md", "[[Target#Heading]] [[Block#^ref1]]");
    const { repo, indexer } = makeComponents(vaultRoot);
    indexer.indexNote("Links.md");

    const note = repo.getNote("Links.md");
    const headingLink = note!.links.find((l) => l.target === "Target");
    expect(headingLink?.heading).toBe("Heading");

    const blockLink = note!.links.find((l) => l.target === "Block");
    expect(blockLink?.block).toBe("ref1");
  });

  it("throws on missing file", () => {
    const { indexer } = makeComponents(vaultRoot);
    expect(() => indexer.indexNote("does-not-exist.md")).toThrow();
  });
});

// ---------------------------------------------------------------------------
// describe: buildFull
// ---------------------------------------------------------------------------

describe("Indexer.buildFull", () => {
  let vaultRoot: string;

  beforeEach(() => {
    vaultRoot = makeTempVault();
  });

  afterEach(() => {
    fs.rmSync(vaultRoot, { recursive: true, force: true });
  });

  it("indexes all .md files, including subdirectory notes", async () => {
    writeNote(vaultRoot, "Root.md", "root");
    writeNote(vaultRoot, "sub/Sub.md", "sub");
    writeNote(vaultRoot, "sub/deep/Deep.md", "deep");

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    const paths = repo.allPaths().sort();
    expect(paths).toEqual(["Root.md", "sub/Sub.md", "sub/deep/Deep.md"].sort());
  });

  it("skips .obsidian directory", async () => {
    writeNote(vaultRoot, "Normal.md", "normal");
    writeNote(vaultRoot, ".obsidian/config.md", "config");
    writeNote(vaultRoot, ".obsidian/plugins/plugin.md", "plugin");

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    const paths = repo.allPaths();
    expect(paths).toEqual(["Normal.md"]);
  });

  it("skips .obsidian-mcp directory", async () => {
    writeNote(vaultRoot, "Keep.md", "keep");
    writeNote(vaultRoot, ".obsidian-mcp/index.md", "meta");

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    expect(repo.allPaths()).toEqual(["Keep.md"]);
  });

  it("skips .git directory", async () => {
    writeNote(vaultRoot, "Keep.md", "keep");
    writeNote(vaultRoot, ".git/COMMIT_EDITMSG", "msg");

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    expect(repo.allPaths()).toEqual(["Keep.md"]);
  });

  it("skips node_modules directory", async () => {
    writeNote(vaultRoot, "Keep.md", "keep");
    writeNote(vaultRoot, "node_modules/readme.md", "readme");

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    expect(repo.allPaths()).toEqual(["Keep.md"]);
  });

  it("skips dotfiles (directories starting with .)", async () => {
    writeNote(vaultRoot, "Keep.md", "keep");
    writeNote(vaultRoot, ".hidden/note.md", "hidden");

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    expect(repo.allPaths()).toEqual(["Keep.md"]);
  });

  it("does not index non-.md files", async () => {
    writeNote(vaultRoot, "Note.md", "note");
    fs.writeFileSync(path.join(vaultRoot, "image.png"), "binary");
    fs.writeFileSync(path.join(vaultRoot, "data.json"), "{}");

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    expect(repo.allPaths()).toEqual(["Note.md"]);
  });

  it("is idempotent — running twice does not duplicate notes", async () => {
    writeNote(vaultRoot, "A.md", "body");

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();
    await indexer.buildFull();

    expect(repo.allPaths()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// describe: resolveAll
// ---------------------------------------------------------------------------

describe("Indexer.resolveAll (via buildFull)", () => {
  let vaultRoot: string;

  beforeEach(() => {
    vaultRoot = makeTempVault();
  });

  afterEach(() => {
    fs.rmSync(vaultRoot, { recursive: true, force: true });
  });

  it("sets dst_path for resolvable links after buildFull", async () => {
    writeNote(vaultRoot, "A.md", "# A\nsome content");
    writeNote(vaultRoot, "B.md", noteWithFrontmatter({ links: ["[[A]]"] }));

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    // backlinks('A.md') should include B.md
    const bl = repo.backlinks("A.md");
    expect(bl).toContain("B.md");
  });

  it("leaves dst_path null for missing link targets (broken links)", async () => {
    writeNote(vaultRoot, "B.md", noteWithFrontmatter({ links: ["[[MissingNote]]"] }));

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    const broken = repo.brokenLinks();
    expect(broken.length).toBeGreaterThan(0);
    expect(broken.some((l) => l.src === "B.md")).toBe(true);
  });

  it("can un-break a link: B links [[A]], A absent, then A added via reindexIncremental", async () => {
    writeNote(vaultRoot, "B.md", noteWithFrontmatter({ links: ["[[A]]"] }));

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    // Initially broken
    expect(repo.brokenLinks().some((l) => l.src === "B.md")).toBe(true);

    // Now create A
    writeNote(vaultRoot, "A.md", "# A content");
    await indexer.reindexIncremental(["A.md"]);

    // B's link to A should now be resolved
    const broken = repo.brokenLinks();
    expect(broken.some((l) => l.src === "B.md")).toBe(false);

    // backlinks('A.md') should now include B.md
    expect(repo.backlinks("A.md")).toContain("B.md");
  });
});

// ---------------------------------------------------------------------------
// describe: reindexIncremental
// ---------------------------------------------------------------------------

describe("Indexer.reindexIncremental", () => {
  let vaultRoot: string;

  beforeEach(() => {
    vaultRoot = makeTempVault();
  });

  afterEach(() => {
    fs.rmSync(vaultRoot, { recursive: true, force: true });
  });

  it("re-indexes changed notes (updates title on disk change)", async () => {
    writeNote(vaultRoot, "Note.md", noteWithFrontmatter({ title: "Old Title" }));
    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    expect(repo.getNote("Note.md")!.title).toBe("Old Title");

    // Update on disk
    writeNote(vaultRoot, "Note.md", noteWithFrontmatter({ title: "New Title" }));
    await indexer.reindexIncremental(["Note.md"]);

    expect(repo.getNote("Note.md")!.title).toBe("New Title");
  });

  it("deletes note from index when removed from disk", async () => {
    writeNote(vaultRoot, "A.md", "# A");
    writeNote(vaultRoot, "B.md", noteWithFrontmatter({ links: ["[[A]]"] }));
    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    expect(repo.getNote("A.md")).toBeDefined();
    expect(repo.backlinks("A.md")).toContain("B.md");

    // Delete A from disk
    fs.rmSync(path.join(vaultRoot, "A.md"));
    await indexer.reindexIncremental(["A.md"]);

    // A removed from index
    expect(repo.getNote("A.md")).toBeUndefined();
    // B's link to A should now be broken
    expect(repo.brokenLinks().some((l) => l.src === "B.md")).toBe(true);
  });

  it("handles a mix of new, changed, and deleted paths", async () => {
    writeNote(vaultRoot, "Keep.md", "keep");
    writeNote(vaultRoot, "Old.md", noteWithFrontmatter({ title: "Old" }));
    writeNote(vaultRoot, "Delete.md", "delete me");

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    // Update Old.md, delete Delete.md, add New.md
    writeNote(vaultRoot, "Old.md", noteWithFrontmatter({ title: "Updated" }));
    fs.rmSync(path.join(vaultRoot, "Delete.md"));
    writeNote(vaultRoot, "New.md", "new note");

    await indexer.reindexIncremental(["Old.md", "Delete.md", "New.md"]);

    expect(repo.getNote("Old.md")!.title).toBe("Updated");
    expect(repo.getNote("Delete.md")).toBeUndefined();
    expect(repo.getNote("New.md")).toBeDefined();
    expect(repo.getNote("Keep.md")).toBeDefined();
  });

  it("calls resolveAll after incremental (links updated after delete)", async () => {
    writeNote(vaultRoot, "A.md", "# A");
    writeNote(vaultRoot, "B.md", noteWithFrontmatter({ links: ["[[A]]"] }));
    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    // B links A — should be resolved
    expect(repo.brokenLinks().some((l) => l.src === "B.md")).toBe(false);

    // Delete A
    fs.rmSync(path.join(vaultRoot, "A.md"));
    await indexer.reindexIncremental(["A.md"]);

    // B's link now broken
    expect(repo.brokenLinks().some((l) => l.src === "B.md")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// describe: reconcile
// ---------------------------------------------------------------------------

describe("Indexer.reconcile", () => {
  let vaultRoot: string;

  beforeEach(() => {
    vaultRoot = makeTempVault();
  });

  afterEach(() => {
    fs.rmSync(vaultRoot, { recursive: true, force: true });
  });

  it("indexes new files not yet in catalog", async () => {
    const { repo, indexer } = makeComponents(vaultRoot);
    // Index empty vault first
    await indexer.buildFull();
    expect(repo.allPaths()).toHaveLength(0);

    // Add a file while "server was offline"
    writeNote(vaultRoot, "New.md", noteWithFrontmatter({ title: "New Note" }));

    // reconcile picks it up
    await indexer.reconcile();

    const note = repo.getNote("New.md");
    expect(note).toBeDefined();
    expect(note!.title).toBe("New Note");
  });

  it("removes catalog entries for files deleted from disk", async () => {
    writeNote(vaultRoot, "Present.md", "keep");
    writeNote(vaultRoot, "Gone.md", "delete me");

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    expect(repo.getNote("Gone.md")).toBeDefined();

    // Delete from disk without going through indexer
    fs.rmSync(path.join(vaultRoot, "Gone.md"));

    await indexer.reconcile();

    expect(repo.getNote("Gone.md")).toBeUndefined();
    expect(repo.getNote("Present.md")).toBeDefined();
  });

  it("re-indexes files whose mtime is newer than stored mtime", async () => {
    writeNote(vaultRoot, "Changed.md", noteWithFrontmatter({ title: "Before" }));

    const { db, repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    expect(repo.getNote("Changed.md")!.title).toBe("Before");

    // Update file content on disk
    writeNote(vaultRoot, "Changed.md", noteWithFrontmatter({ title: "After" }));

    // Simulate a stale catalog by setting stored mtime to 0 (older than any real mtime).
    // This guarantees reconcile sees disk mtime > stored mtime regardless of FS speed.
    db.prepare("UPDATE notes SET mtime = 0 WHERE path = 'Changed.md'").run();

    await indexer.reconcile();

    const note = repo.getNote("Changed.md");
    expect(note!.title).toBe("After");
  });

  it("reconcile resolves links across unchanged notes after adding new target", async () => {
    writeNote(vaultRoot, "B.md", noteWithFrontmatter({ links: ["[[A]]"] }));
    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    // B's link to A is broken
    expect(repo.brokenLinks().some((l) => l.src === "B.md")).toBe(true);

    // A appears on disk (offline creation)
    writeNote(vaultRoot, "A.md", "# A content");
    await indexer.reconcile();

    // Link should now be resolved
    expect(repo.brokenLinks().some((l) => l.src === "B.md")).toBe(false);
    expect(repo.backlinks("A.md")).toContain("B.md");
  });
});

// ---------------------------------------------------------------------------
// FX1: buildFull writes last_full_sync meta
// ---------------------------------------------------------------------------

describe("FX1: buildFull writes last_full_sync meta", () => {
  let vaultRoot: string;

  beforeEach(() => {
    vaultRoot = makeTempVault();
  });

  afterEach(() => {
    fs.rmSync(vaultRoot, { recursive: true, force: true });
  });

  it("getMeta('last_full_sync') is a parseable epoch ms > 0 after buildFull", async () => {
    writeNote(vaultRoot, "A.md", "body");
    const { repo, indexer } = makeComponents(vaultRoot);

    const before = Date.now();
    await indexer.buildFull();
    const after = Date.now();

    const raw = repo.getMeta("last_full_sync");
    expect(raw).toBeDefined();
    const ts = Number(raw);
    expect(Number.isFinite(ts)).toBe(true);
    expect(ts).toBeGreaterThan(0);
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);
  });

  it("last_full_sync is updated on a second buildFull call", async () => {
    writeNote(vaultRoot, "A.md", "body");
    const { repo, indexer } = makeComponents(vaultRoot);

    await indexer.buildFull();
    const first = Number(repo.getMeta("last_full_sync"));

    // Small delay to ensure timestamp differs
    await new Promise((r) => setTimeout(r, 5));

    await indexer.buildFull();
    const second = Number(repo.getMeta("last_full_sync"));

    expect(second).toBeGreaterThanOrEqual(first);
  });
});

// ---------------------------------------------------------------------------
// FX2: indexing flag (multi-process lock via meta)
// ---------------------------------------------------------------------------

describe("FX2: isIndexing flag set during / cleared after buildFull", () => {
  let vaultRoot: string;

  beforeEach(() => {
    vaultRoot = makeTempVault();
  });

  afterEach(() => {
    fs.rmSync(vaultRoot, { recursive: true, force: true });
  });

  it("isIndexing() returns false before buildFull", () => {
    const { indexer } = makeComponents(vaultRoot);
    expect(indexer.isIndexing()).toBe(false);
  });

  it("isIndexing() returns false after buildFull completes normally", async () => {
    writeNote(vaultRoot, "A.md", "body");
    const { indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();
    expect(indexer.isIndexing()).toBe(false);
  });

  it("isIndexing() is cleared even when indexNote throws (try/finally)", async () => {
    // Write one valid file and one we'll make unreadable
    writeNote(vaultRoot, "Good.md", "body");
    writeNote(vaultRoot, "Bad.md", "secret");
    // Make Bad.md unreadable so indexNote will throw for it
    fs.chmodSync(path.join(vaultRoot, "Bad.md"), 0o000);

    const { indexer } = makeComponents(vaultRoot);
    // buildFull must NOT throw (it logs and continues)
    await expect(indexer.buildFull()).resolves.not.toThrow();
    // Flag must be cleared regardless
    expect(indexer.isIndexing()).toBe(false);

    // Restore permissions for cleanup
    fs.chmodSync(path.join(vaultRoot, "Bad.md"), 0o644);
  });

  it("isIndexing() is true DURING buildFull (captured via intercepted setMeta)", async () => {
    writeNote(vaultRoot, "A.md", "body");
    const { repo, indexer } = makeComponents(vaultRoot);

    const states: boolean[] = [];
    const originalSetMeta = repo.setMeta.bind(repo);
    // Spy: record isIndexing state right after the first setMeta call (indexing=1)
    let firstCall = true;
    repo.setMeta = (key: string, value: string) => {
      originalSetMeta(key, value);
      if (firstCall && key === "indexing") {
        firstCall = false;
        states.push(indexer.isIndexing());
      }
    };

    await indexer.buildFull();

    // During the first setMeta('indexing','1'), isIndexing should have been true
    expect(states).toContain(true);
    // After completion it should be false
    expect(indexer.isIndexing()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// FX3: scoped resolve in reindexIncremental
// ---------------------------------------------------------------------------

describe("FX3: scoped resolve in reindexIncremental (un-break and break)", () => {
  let vaultRoot: string;

  beforeEach(() => {
    vaultRoot = makeTempVault();
  });

  afterEach(() => {
    fs.rmSync(vaultRoot, { recursive: true, force: true });
  });

  it("adding a target note un-breaks inbound links (scoped resolve)", async () => {
    // B has a link to A, but A does not exist yet
    writeNote(vaultRoot, "B.md", noteWithFrontmatter({ links: ["[[A]]"] }));
    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    expect(repo.brokenLinks().some((l) => l.src === "B.md")).toBe(true);

    // Now add A and reindex it incrementally
    writeNote(vaultRoot, "A.md", "# A content");
    await indexer.reindexIncremental(["A.md"]);

    // B's link to A should now be resolved
    expect(repo.brokenLinks().some((l) => l.src === "B.md")).toBe(false);
    expect(repo.backlinks("A.md")).toContain("B.md");
  });

  it("deleting a target note breaks inbound links (scoped resolve)", async () => {
    writeNote(vaultRoot, "A.md", "# A");
    writeNote(vaultRoot, "B.md", noteWithFrontmatter({ links: ["[[A]]"] }));
    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    // Initially B's link to A is resolved
    expect(repo.brokenLinks().some((l) => l.src === "B.md")).toBe(false);
    expect(repo.backlinks("A.md")).toContain("B.md");

    // Delete A
    fs.rmSync(path.join(vaultRoot, "A.md"));
    await indexer.reindexIncremental(["A.md"]);

    // B's link to A should now be broken
    expect(repo.brokenLinks().some((l) => l.src === "B.md")).toBe(true);
  });

  it("linkRowsByTargets returns rows whose target basename matches given basenames", () => {
    const db = openDatabase(":memory:");
    const repo = new IndexRepository(db);

    repo.upsertNote({
      path: "B.md", title: "B", mtime: 1, frontmatter: {}, body: "",
      links: [
        { raw: "[[A]]", target: "A", dstPath: null, type: "wikilink" },
        { raw: "[[C]]", target: "C", dstPath: null, type: "wikilink" },
      ],
      tags: [], aliases: [],
    });
    repo.upsertNote({
      path: "D.md", title: "D", mtime: 1, frontmatter: {}, body: "",
      links: [{ raw: "[[A]]", target: "A", dstPath: null, type: "wikilink" }],
      tags: [], aliases: [],
    });

    const rows = repo.linkRowsByTargets(["A"]);
    // Should return rows for target "A" (from B.md and D.md), not "C"
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.target === "A")).toBe(true);
    const srcs = rows.map((r) => r.src).sort();
    expect(srcs).toEqual(["B.md", "D.md"]);
  });
});

// ---------------------------------------------------------------------------
// FX4: symlink handling in buildFull
// ---------------------------------------------------------------------------

describe("FX4: symlink handling in buildFull", () => {
  let vaultRoot: string;

  beforeEach(() => {
    vaultRoot = makeTempVault();
  });

  afterEach(() => {
    fs.rmSync(vaultRoot, { recursive: true, force: true });
  });

  it("indexes a symlinked .md file whose realpath stays inside the vault", async () => {
    // Real note inside vault
    writeNote(vaultRoot, "Real.md", "# Real note");
    // Create a symlink inside vault pointing to the same vault file
    const symTarget = path.join(vaultRoot, "Real.md");
    const symLink = path.join(vaultRoot, "Linked.md");
    fs.symlinkSync(symTarget, symLink);

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    const paths = repo.allPaths().sort();
    expect(paths).toContain("Linked.md");
    expect(paths).toContain("Real.md");
  });

  it("does NOT index a symlinked .md whose realpath escapes the vault", async () => {
    // Create an external temp file
    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), "ext-vault-"));
    const externalNote = path.join(externalDir, "External.md");
    fs.writeFileSync(externalNote, "# External");

    // Symlink inside vault pointing outside
    const symLink = path.join(vaultRoot, "EscapeLink.md");
    fs.symlinkSync(externalNote, symLink);

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    const paths = repo.allPaths();
    expect(paths).not.toContain("EscapeLink.md");

    // Cleanup
    fs.rmSync(externalDir, { recursive: true, force: true });
  });

  it("follows a symlinked directory whose realpath stays inside the vault", async () => {
    // Create a real subdirectory with a note
    writeNote(vaultRoot, "subdir/Note.md", "# Subdir note");
    // Create a symlink to that subdir
    const realSubdir = path.join(vaultRoot, "subdir");
    const symlinkDir = path.join(vaultRoot, "linked-subdir");
    fs.symlinkSync(realSubdir, symlinkDir);

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    const paths = repo.allPaths().sort();
    expect(paths).toContain("subdir/Note.md");
    expect(paths).toContain("linked-subdir/Note.md");
  });

  it("does NOT follow a symlinked directory whose realpath escapes the vault", async () => {
    // External dir with a note
    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), "ext-dir-"));
    fs.writeFileSync(path.join(externalDir, "Secret.md"), "secret");

    // Symlink inside vault to external dir
    const symlinkDir = path.join(vaultRoot, "escape-dir");
    fs.symlinkSync(externalDir, symlinkDir);

    writeNote(vaultRoot, "Safe.md", "keep");

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    const paths = repo.allPaths();
    expect(paths).toContain("Safe.md");
    expect(paths.some((p) => p.includes("escape-dir"))).toBe(false);
    expect(paths.some((p) => p.includes("Secret"))).toBe(false);

    // Cleanup
    fs.rmSync(externalDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// MF: malformed YAML frontmatter — note must still be indexed (not dropped)
// ---------------------------------------------------------------------------

describe("Malformed-YAML frontmatter: note is indexed, not dropped", () => {
  let vaultRoot: string;

  beforeEach(() => {
    vaultRoot = makeTempVault();
  });

  afterEach(() => {
    fs.rmSync(vaultRoot, { recursive: true, force: true });
  });

  it("MF-indexNote: indexNote does NOT throw on malformed YAML frontmatter", () => {
    // Replicates real vault template: unquoted `[...]` triggers YAMLException in js-yaml
    const malformedContent =
      "---\ntitle: MOC — [FILL: nome do discovery]\narea: Projetos\n---\nBody searchable content here";
    writeNote(vaultRoot, "Template.md", malformedContent);

    const { indexer } = makeComponents(vaultRoot);
    // Must NOT throw — graceful degradation
    expect(() => indexer.indexNote("Template.md")).not.toThrow();
  });

  it("MF-inIndex: note with malformed YAML IS in index after buildFull", async () => {
    const normalContent = "---\ntitle: Normal\n---\nNormal body";
    const malformedContent =
      "---\ntitle: MOC — [FILL: nome do discovery]\narea: Projetos\n---\nUniqueBodyWord xyzzy123";
    writeNote(vaultRoot, "Normal.md", normalContent);
    writeNote(vaultRoot, "Template.md", malformedContent);

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    // Both notes must be indexed — not just Normal.md
    const paths = repo.allPaths();
    expect(paths).toContain("Normal.md");
    expect(paths).toContain("Template.md");
  });

  it("MF-fts: malformed-YAML note body is FTS-searchable after buildFull", async () => {
    const malformedContent =
      "---\ntitle: MOC — [FILL: nome do discovery]\narea: Projetos\n---\nUniqueBodyWord xyzzy123";
    writeNote(vaultRoot, "Template.md", malformedContent);

    const { repo, indexer } = makeComponents(vaultRoot);
    await indexer.buildFull();

    // Body word must be searchable via FTS
    const hits = repo.ftsSearch("xyzzy123", 10);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.path === "Template.md")).toBe(true);
  });

  it("MF-emptyFm: malformed-YAML note is indexed with empty frontmatter", () => {
    const malformedContent =
      "---\ntitle: MOC — [FILL: nome]\n---\nBody text";
    writeNote(vaultRoot, "Template.md", malformedContent);

    const { repo, indexer } = makeComponents(vaultRoot);
    indexer.indexNote("Template.md");

    const note = repo.getNote("Template.md");
    expect(note).toBeDefined();
    // frontmatter is empty (unparseable YAML → degraded to {})
    expect(note!.frontmatter).toEqual({});
    // title falls back to basename
    expect(note!.title).toBe("Template");
    // body is preserved
    expect(note!.body).toContain("Body text");
  });
});

// ---------------------------------------------------------------------------
// describe: allLinkRows + setLinkDst on repository (new methods)
// ---------------------------------------------------------------------------

describe("IndexRepository.allLinkRows / setLinkDst", () => {
  it("allLinkRows returns rowid, src, and target for all link rows", () => {
    const db = openDatabase(":memory:");
    const repo = new IndexRepository(db);

    repo.upsertNote({
      path: "A.md",
      title: "A",
      mtime: 1,
      frontmatter: {},
      body: "",
      links: [
        { raw: "[[B]]", target: "B", dstPath: null, type: "wikilink" },
        { raw: "[[C]]", target: "C", dstPath: null, type: "wikilink" },
      ],
      tags: [],
      aliases: [],
    });

    const rows = repo.allLinkRows();
    expect(rows.length).toBe(2);
    expect(rows.every((r) => typeof r.id === "number")).toBe(true);
    expect(rows.map((r) => r.target).sort()).toEqual(["B", "C"]);
    expect(rows.every((r) => r.src === "A.md")).toBe(true);
  });

  it("setLinkDst updates dst_path for the given rowid", () => {
    const db = openDatabase(":memory:");
    const repo = new IndexRepository(db);

    repo.upsertNote({
      path: "X.md",
      title: "X",
      mtime: 1,
      frontmatter: {},
      body: "",
      links: [{ raw: "[[Y]]", target: "Y", dstPath: null, type: "wikilink" }],
      tags: [],
      aliases: [],
    });

    const rows = repo.allLinkRows();
    expect(rows).toHaveLength(1);
    const { id } = rows[0]!;

    repo.setLinkDst(id, "Y.md");

    const note = repo.getNote("X.md");
    expect(note!.links[0]!.dstPath).toBe("Y.md");
  });

  it("setLinkDst can set dst_path back to null", () => {
    const db = openDatabase(":memory:");
    const repo = new IndexRepository(db);

    repo.upsertNote({
      path: "M.md",
      title: "M",
      mtime: 1,
      frontmatter: {},
      body: "",
      links: [{ raw: "[[N]]", target: "N", dstPath: "N.md", type: "wikilink" }],
      tags: [],
      aliases: [],
    });

    const rows = repo.allLinkRows();
    repo.setLinkDst(rows[0]!.id, null);

    const note = repo.getNote("M.md");
    expect(note!.links[0]!.dstPath).toBeNull();
  });
});
