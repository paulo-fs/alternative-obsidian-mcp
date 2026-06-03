import { describe, it, expect, afterEach } from "vitest";
import { join } from "node:path";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { openDatabase, initSchema, SCHEMA_VERSION } from "../../src/index/schema.js";

// Helper: list all table/index names from sqlite_master
function masterNames(db: Database.Database, type: string): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = ?")
    .all(type)
    .map((r) => (r as { name: string }).name);
}

describe("schema", () => {
  const tmpDbs: string[] = [];

  function makeTmpDb(): string {
    const dir = join(tmpdir(), `obsidian-mcp-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "test.db");
    tmpDbs.push(dir);
    return path;
  }

  afterEach(() => {
    for (const dir of tmpDbs.splice(0)) {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("openDatabase(:memory:)", () => {
    it("creates all required tables", () => {
      const db = openDatabase(":memory:");
      const tables = masterNames(db, "table");
      expect(tables).toContain("notes");
      expect(tables).toContain("links");
      expect(tables).toContain("tags");
      expect(tables).toContain("aliases");
      expect(tables).toContain("meta");
      db.close();
    });

    it("creates notes_fts virtual table", () => {
      const db = openDatabase(":memory:");
      // FTS5 virtual tables appear as 'table' type in sqlite_master
      const tables = masterNames(db, "table");
      expect(tables).toContain("notes_fts");
      db.close();
    });

    it("creates all required indexes", () => {
      const db = openDatabase(":memory:");
      const indexes = masterNames(db, "index");
      expect(indexes).toContain("idx_links_dst");
      expect(indexes).toContain("idx_links_src");
      expect(indexes).toContain("idx_tags_tag");
      expect(indexes).toContain("idx_aliases_alias");
      db.close();
    });

    it("stores schema_version = SCHEMA_VERSION in meta", () => {
      const db = openDatabase(":memory:");
      const row = db
        .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
        .get() as { value: string } | undefined;
      expect(row).toBeDefined();
      expect(Number(row!.value)).toBe(SCHEMA_VERSION);
      db.close();
    });

    it("initSchema is idempotent — calling twice does not error or duplicate", () => {
      const db = openDatabase(":memory:");
      expect(() => initSchema(db)).not.toThrow();
      const tables = masterNames(db, "table");
      // notes should appear exactly once (CREATE TABLE IF NOT EXISTS)
      expect(tables.filter((t) => t === "notes").length).toBe(1);
      db.close();
    });
  });

  describe("FTS5 + BM25", () => {
    it("supports INSERT into notes_fts and ranked MATCH query (validates FTS5/bm25 premise)", () => {
      const db = openDatabase(":memory:");

      // Insert two notes into the notes table first
      db.prepare("INSERT INTO notes (path, title, mtime, frontmatter) VALUES (?, ?, ?, ?)").run(
        "note1.md",
        "Hello World",
        Date.now(),
        "{}"
      );
      db.prepare("INSERT INTO notes (path, title, mtime, frontmatter) VALUES (?, ?, ?, ?)").run(
        "note2.md",
        "Unrelated",
        Date.now(),
        "{}"
      );

      // Insert into FTS table
      db.prepare("INSERT INTO notes_fts (path, title, body) VALUES (?, ?, ?)").run(
        "note1.md",
        "Hello World",
        "This note is about hello world programming"
      );
      db.prepare("INSERT INTO notes_fts (path, title, body) VALUES (?, ?, ?)").run(
        "note2.md",
        "Unrelated",
        "Something completely different"
      );

      // BM25 ranked search — matching query from design §3
      const results = db
        .prepare(
          "SELECT path, bm25(notes_fts) AS s FROM notes_fts WHERE notes_fts MATCH ? ORDER BY s LIMIT 10"
        )
        .all("hello") as { path: string; s: number }[];

      expect(results.length).toBeGreaterThan(0);
      expect(results[0].path).toBe("note1.md");
      // bm25 returns negative scores (lower = more relevant) — just assert it's a number
      expect(typeof results[0].s).toBe("number");
      db.close();
    });

    it("snippet() function works on notes_fts", () => {
      const db = openDatabase(":memory:");
      db.prepare("INSERT INTO notes_fts (path, title, body) VALUES (?, ?, ?)").run(
        "snip.md",
        "Snippet Test",
        "The quick brown fox jumps over the lazy dog"
      );

      const row = db
        .prepare(
          "SELECT snippet(notes_fts, 2, '«', '»', '…', 12) AS snip FROM notes_fts WHERE notes_fts MATCH ?"
        )
        .get("fox") as { snip: string } | undefined;

      expect(row).toBeDefined();
      expect(row!.snip).toContain("«fox»");
      db.close();
    });
  });

  describe("WAL mode (file-based db)", () => {
    it("PRAGMA journal_mode returns 'wal' for file-based db", () => {
      const dbPath = makeTmpDb();
      const db = openDatabase(dbPath);
      const row = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(row.journal_mode).toBe("wal");
      db.close();
    });

    it(":memory: db returns 'memory' journal_mode (not wal — expected)", () => {
      const db = openDatabase(":memory:");
      const row = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      // :memory: ignores WAL pragma, returns 'memory' — this is correct behavior
      expect(row.journal_mode).toBe("memory");
      db.close();
    });
  });

  describe("idempotency — reopening existing db", () => {
    it("reopening existing db file and calling openDatabase does not error or duplicate tables", () => {
      const dbPath = makeTmpDb();

      const db1 = openDatabase(dbPath);
      db1.close();

      // Reopen — should not throw and schema should be intact
      const db2 = openDatabase(dbPath);
      const tables = masterNames(db2, "table");
      expect(tables).toContain("notes");
      expect(tables).toContain("notes_fts");
      // notes should still appear exactly once
      expect(tables.filter((t) => t === "notes").length).toBe(1);
      db2.close();
    });

    it("schema_version in meta remains = SCHEMA_VERSION after reopen", () => {
      const dbPath = makeTmpDb();
      const db1 = openDatabase(dbPath);
      db1.close();

      const db2 = openDatabase(dbPath);
      const row = db2
        .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
        .get() as { value: string } | undefined;
      expect(Number(row!.value)).toBe(SCHEMA_VERSION);
      db2.close();
    });
  });

  describe("schema version guard — F5", () => {
    it("throws when DB has a schema_version GREATER than SCHEMA_VERSION (from newer software)", () => {
      const dbPath = makeTmpDb();

      // Open a fresh DB (sets version = SCHEMA_VERSION), then manually bump it higher.
      const db1 = openDatabase(dbPath);
      db1.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(
        String(SCHEMA_VERSION + 1)
      );
      db1.close();

      // Reopening must throw — DB is from newer software.
      expect(() => openDatabase(dbPath)).toThrow(/newer software/i);
    });

    it("throws when DB has a schema_version LESS than SCHEMA_VERSION with no migration path", () => {
      // Only meaningful once SCHEMA_VERSION > 1; skip gracefully if at v1 with no lower version.
      if (SCHEMA_VERSION <= 1) {
        // At v1 there is no v0 to test with a real DB. Simulate by inserting version 0 directly.
        const dbPath = makeTmpDb();
        const db1 = new Database(dbPath);
        // Manually bootstrap the schema and insert an old version row.
        db1.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);`);
        db1.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '0')").run();
        db1.close();

        expect(() => openDatabase(dbPath)).toThrow(/no migration/i);
        return;
      }

      const dbPath = makeTmpDb();
      const db1 = openDatabase(dbPath);
      db1.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(
        String(SCHEMA_VERSION - 1)
      );
      db1.close();

      expect(() => openDatabase(dbPath)).toThrow(/no migration/i);
    });
  });

  describe("notes table structure", () => {
    it("notes columns match schema (path PK, title, mtime, frontmatter)", () => {
      const db = openDatabase(":memory:");
      // Insert and read back to confirm columns exist and types work
      db.prepare(
        "INSERT INTO notes (path, title, mtime, frontmatter) VALUES (?, ?, ?, ?)"
      ).run("a/b.md", "My Title", 1700000000000, '{"status":"draft"}');

      const row = db
        .prepare("SELECT path, title, mtime, frontmatter FROM notes WHERE path = ?")
        .get("a/b.md") as { path: string; title: string; mtime: number; frontmatter: string };

      expect(row.path).toBe("a/b.md");
      expect(row.title).toBe("My Title");
      expect(row.mtime).toBe(1700000000000);
      expect(JSON.parse(row.frontmatter)).toEqual({ status: "draft" });
      db.close();
    });

    // F11: assert notes.body column exists (schema contract)
    it("F11: notes.body column exists and round-trips correctly", () => {
      const db = openDatabase(":memory:");
      db.prepare(
        "INSERT INTO notes (path, title, mtime, frontmatter, body) VALUES (?, ?, ?, ?, ?)"
      ).run("body-test.md", "Body Test", 1700000000000, "{}", "The note body text.");

      const row = db
        .prepare("SELECT body FROM notes WHERE path = ?")
        .get("body-test.md") as { body: string };

      expect(row.body).toBe("The note body text.");
      db.close();
    });
  });

  describe("links table structure", () => {
    it("links columns match schema (src, dst_raw, dst_path, type, heading, block)", () => {
      const db = openDatabase(":memory:");
      db.prepare(
        "INSERT INTO links (src, dst_raw, dst_path, type, heading, block) VALUES (?, ?, ?, ?, ?, ?)"
      ).run("from.md", "[[Target]]", "target.md", "wikilink", null, null);

      const row = db
        .prepare("SELECT * FROM links WHERE src = ?")
        .get("from.md") as { src: string; dst_raw: string; dst_path: string | null; type: string };

      expect(row.src).toBe("from.md");
      expect(row.dst_raw).toBe("[[Target]]");
      expect(row.dst_path).toBe("target.md");
      expect(row.type).toBe("wikilink");
      db.close();
    });

    // F12: assert links.target column exists (schema contract)
    it("F12: links.target column exists and round-trips correctly", () => {
      const db = openDatabase(":memory:");
      db.prepare(
        "INSERT INTO links (src, dst_raw, target, dst_path, type, heading, block) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).run("src.md", "[[MyTarget]]", "MyTarget", "dst.md", "wikilink", null, null);

      const row = db
        .prepare("SELECT target FROM links WHERE src = ?")
        .get("src.md") as { target: string };

      expect(row.target).toBe("MyTarget");
      db.close();
    });
  });
});
