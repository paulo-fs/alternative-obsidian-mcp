import { describe, it, expect, beforeEach } from "vitest";
import { openDatabase } from "../../src/index/schema.js";
import { IndexRepository, type NoteRecord } from "../../src/index/repository.js";
import { SearchService } from "../../src/services/search.js";
import type Database from "better-sqlite3";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeDb(): Database.Database {
  return openDatabase(":memory:");
}

function upsert(repo: IndexRepository, overrides: Partial<NoteRecord> = {}): void {
  repo.upsertNote({
    path: "notes/default.md",
    title: "Default",
    mtime: Date.now(),
    frontmatter: {},
    body: "default body",
    links: [],
    tags: [],
    aliases: [],
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Fixtures — a small set of notes for all tests
// ---------------------------------------------------------------------------

let db: Database.Database;
let repo: IndexRepository;
let svc: SearchService;

beforeEach(() => {
  db = makeDb();
  repo = new IndexRepository(db);
  svc = new SearchService(repo);

  // Note A: tagged + frontmatter status=done + has "typescript" in body
  upsert(repo, {
    path: "notes/typescript.md",
    title: "TypeScript Guide",
    body: "TypeScript is a strongly typed superset of JavaScript.",
    tags: ["typescript", "programming"],
    frontmatter: { status: "done" },
  });

  // Note B: tagged + frontmatter status=draft + has "javascript" in body
  upsert(repo, {
    path: "notes/javascript.md",
    title: "JavaScript Basics",
    body: "JavaScript is the language of the web.",
    tags: ["javascript", "programming"],
    frontmatter: { status: "draft" },
  });

  // Note C: nested tag, frontmatter status=done
  upsert(repo, {
    path: "notes/react.md",
    title: "React Overview",
    body: "React is a UI library built on JavaScript.",
    tags: ["programming/frontend", "javascript"],
    frontmatter: { status: "done" },
  });

  // Note D: unrelated
  upsert(repo, {
    path: "notes/cooking.md",
    title: "Cooking Recipes",
    body: "How to make pasta and other Italian dishes.",
    tags: ["cooking"],
    frontmatter: { status: "draft" },
  });
});

// ---------------------------------------------------------------------------
// SearchService.search
// ---------------------------------------------------------------------------

describe("SearchService.search", () => {
  it("returns ranked BM25 hits for a matching query", () => {
    const hits = svc.search("TypeScript");
    expect(hits.length).toBeGreaterThan(0);
    // typescript.md should rank highest since title+body both contain it
    expect(hits[0].path).toBe("notes/typescript.md");
  });

  it("returns empty array for empty query", () => {
    expect(svc.search("")).toEqual([]);
  });

  it("respects the limit parameter", () => {
    const hits = svc.search("JavaScript", 1);
    expect(hits.length).toBe(1);
  });

  it("uses default limit of 20", () => {
    // With only 4 notes, all that match should be returned (≤ 20)
    const hits = svc.search("JavaScript");
    expect(hits.length).toBeLessThanOrEqual(20);
    expect(hits.length).toBeGreaterThan(0);
  });

  it("returns exactly {path, title, score, snippet} — no full body field (NFR-1)", () => {
    const hits = svc.search("TypeScript");
    expect(hits.length).toBeGreaterThan(0);
    for (const hit of hits) {
      // These four must be present
      expect(hit).toHaveProperty("path");
      expect(hit).toHaveProperty("title");
      expect(hit).toHaveProperty("score");
      expect(hit).toHaveProperty("snippet");
      // 'body' must NOT be present — never return full file contents
      expect(hit).not.toHaveProperty("body");
      // Confirm exact shape: no extra keys
      const keys = Object.keys(hit).sort();
      expect(keys).toEqual(["path", "score", "snippet", "title"]);
    }
  });

  it("snippet is a non-empty string containing a highlight marker", () => {
    const hits = svc.search("TypeScript");
    expect(hits[0].snippet.length).toBeGreaterThan(0);
    // FTS5 snippet() with «» markers
    expect(hits[0].snippet).toMatch(/«|»/);
  });

  it("returns no results for query that matches nothing", () => {
    expect(svc.search("xyznonexistent")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// SearchService.searchByTag
// ---------------------------------------------------------------------------

describe("SearchService.searchByTag", () => {
  it("returns notes with the exact tag", () => {
    const results = svc.searchByTag("typescript");
    expect(results.length).toBe(1);
    expect(results[0].path).toBe("notes/typescript.md");
    expect(results[0].title).toBe("TypeScript Guide");
  });

  it("returns NoteRef shape {path, title} only", () => {
    const results = svc.searchByTag("typescript");
    for (const ref of results) {
      expect(ref).toHaveProperty("path");
      expect(ref).toHaveProperty("title");
      expect(ref).not.toHaveProperty("body");
      expect(ref).not.toHaveProperty("score");
    }
  });

  it("returns multiple notes sharing a tag", () => {
    const results = svc.searchByTag("programming");
    const paths = results.map((r) => r.path).sort();
    expect(paths).toContain("notes/typescript.md");
    expect(paths).toContain("notes/javascript.md");
  });

  it("returns note with nested/hierarchical tag", () => {
    const results = svc.searchByTag("programming/frontend");
    expect(results.length).toBe(1);
    expect(results[0].path).toBe("notes/react.md");
  });

  it("returns empty array when no note has the tag", () => {
    expect(svc.searchByTag("nonexistent-tag")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// SearchService.query
// ---------------------------------------------------------------------------

describe("SearchService.query", () => {
  it("throws when no filter dimension is provided", () => {
    expect(() => svc.query({})).toThrow();
  });

  // F5: empty/whitespace text must be treated as absent (not as a valid dimension)
  it("F5: query({text:''}) throws — empty text is not a valid dimension", () => {
    expect(() => svc.query({ text: "" })).toThrow();
  });

  it("F5: query({text:'   '}) throws — whitespace-only text is not a valid dimension", () => {
    expect(() => svc.query({ text: "   " })).toThrow();
  });

  it("F5: query({text:'', tag:'programming'}) works — tag dimension is sufficient", () => {
    const results = svc.query({ text: "", tag: "programming" });
    const paths = results.map((r) => r.path);
    // Tag dimension applies; text '' is ignored
    expect(paths).toContain("notes/typescript.md");
    expect(paths).toContain("notes/javascript.md");
  });

  it("text-only: returns notes matching the text query", () => {
    const results = svc.query({ text: "TypeScript" });
    const paths = results.map((r) => r.path);
    expect(paths).toContain("notes/typescript.md");
  });

  it("tag-only: returns notes with the given tag", () => {
    const results = svc.query({ tag: "typescript" });
    expect(results.length).toBe(1);
    expect(results[0].path).toBe("notes/typescript.md");
  });

  it("frontmatter-only: returns notes matching {status:'done'}", () => {
    const results = svc.query({ frontmatter: { status: "done" } });
    const paths = results.map((r) => r.path).sort();
    expect(paths).toContain("notes/typescript.md");
    expect(paths).toContain("notes/react.md");
    // draft notes must not appear
    expect(paths).not.toContain("notes/javascript.md");
    expect(paths).not.toContain("notes/cooking.md");
  });

  it("combined text+tag: AND semantics — note matching text but not tag is excluded", () => {
    // react.md has "JavaScript" in body but no "typescript" tag
    // typescript.md has "typescript" tag but body doesn't contain "JavaScript" strongly
    // Only notes matching BOTH text="javascript" AND tag="typescript" → none (or only typescript.md if it has javascript text)
    // Let's use a clear case: text="JavaScript" AND tag="typescript" → should be empty
    const results = svc.query({ text: "JavaScript", tag: "typescript" });
    const paths = results.map((r) => r.path);
    // javascript.md and react.md match text, but neither has "typescript" tag
    // typescript.md has "typescript" tag but "JavaScript" may not match its body strongly
    // → The intersection should not contain javascript.md or react.md
    expect(paths).not.toContain("notes/javascript.md");
    expect(paths).not.toContain("notes/react.md");
  });

  it("combined tag+frontmatter: AND semantics", () => {
    // tag=programming AND status=done → typescript.md (programming+done) and react.md (programming/frontend, done but programming tag not present)
    // Actually: typescript.md has tag "programming" + status=done ✓
    // javascript.md has tag "programming" + status=draft ✗
    const results = svc.query({ tag: "programming", frontmatter: { status: "done" } });
    const paths = results.map((r) => r.path);
    expect(paths).toContain("notes/typescript.md");
    expect(paths).not.toContain("notes/javascript.md"); // draft
    expect(paths).not.toContain("notes/cooking.md");    // no programming tag
  });

  it("combined text+tag+frontmatter: AND across all three dimensions", () => {
    // text=JavaScript, tag=javascript, status=done → react.md (has javascript in body, has javascript tag, status=done)
    const results = svc.query({
      text: "JavaScript",
      tag: "javascript",
      frontmatter: { status: "done" },
    });
    const paths = results.map((r) => r.path);
    expect(paths).toContain("notes/react.md");
    // javascript.md has tag+text but status=draft → excluded
    expect(paths).not.toContain("notes/javascript.md");
  });

  it("returns NoteRef shape {path, title} — no body/score", () => {
    const results = svc.query({ tag: "typescript" });
    for (const ref of results) {
      const keys = Object.keys(ref).sort();
      expect(keys).toEqual(["path", "title"]);
    }
  });

  it("respects limit parameter", () => {
    const results = svc.query({ frontmatter: { status: "done" } }, 1);
    expect(results.length).toBe(1);
  });

  it("default limit is 50", () => {
    const results = svc.query({ frontmatter: { status: "done" } });
    expect(results.length).toBeLessThanOrEqual(50);
  });

  it("frontmatter with multiple keys: AND intersection across keys", () => {
    // status=done AND (a hypothetical second key) — use tags+frontmatter instead
    // Add a note with two specific frontmatter fields
    upsert(repo, {
      path: "notes/multi-fm.md",
      title: "Multi FM",
      body: "multi frontmatter note",
      tags: [],
      frontmatter: { status: "done", category: "tech" },
    });
    const results = svc.query({ frontmatter: { status: "done", category: "tech" } });
    const paths = results.map((r) => r.path);
    expect(paths).toContain("notes/multi-fm.md");
    // notes/typescript.md has status=done but no category=tech
    expect(paths).not.toContain("notes/typescript.md");
  });
});

// ---------------------------------------------------------------------------
// F1: FTS5 query injection / crash prevention — sanitizeFtsQuery
// ---------------------------------------------------------------------------

describe("SearchService.search — FTS5 query sanitization (F1)", () => {
  it("hyphenated term (e.g. knowledge-base) does not throw and returns matching note", () => {
    // Note with "knowledge-base" in body — must not crash FTS5
    upsert(repo, {
      path: "notes/kb.md",
      title: "Knowledge Base",
      body: "This is a knowledge-base article.",
      tags: [],
      frontmatter: {},
    });
    expect(() => svc.search("knowledge-base")).not.toThrow();
    const hits = svc.search("knowledge-base");
    expect(hits.map((h) => h.path)).toContain("notes/kb.md");
  });

  it("query containing a double-quote char does not throw", () => {
    expect(() => svc.search('foo "bar')).not.toThrow();
  });

  it("multi-term query still matches notes containing all terms (implicit AND)", () => {
    // typescript.md body: "TypeScript is a strongly typed superset of JavaScript."
    // Both "TypeScript" and "JavaScript" appear → should match
    const hits = svc.search("TypeScript JavaScript");
    expect(hits.map((h) => h.path)).toContain("notes/typescript.md");
  });

  it("query with FTS5 special chars (* ( : ^) does not throw", () => {
    expect(() => svc.search("typescript*")).not.toThrow();
    expect(() => svc.search("(typescript")).not.toThrow();
    expect(() => svc.search("type:script")).not.toThrow();
    expect(() => svc.search("^typescript")).not.toThrow();
  });

  it("whitespace-only query returns [] (does not call MATCH with empty string)", () => {
    expect(svc.search("   ")).toEqual([]);
    expect(svc.search("\t\n")).toEqual([]);
  });

  it("AND / OR / NOT operators are neutralized (treated as literal tokens)", () => {
    // "a AND b" should NOT be parsed as FTS5 boolean AND — should be treated as 3 literal tokens
    // Should not throw regardless of operator casing
    expect(() => svc.search("a AND b")).not.toThrow();
    expect(() => svc.search("a OR b")).not.toThrow();
    expect(() => svc.search("NOT typescript")).not.toThrow();
  });
});

describe("SearchService.query — FTS5 sanitization in text dimension (F1)", () => {
  it("hyphenated text filter does not throw and matches correctly", () => {
    upsert(repo, {
      path: "notes/kb2.md",
      title: "KB2",
      body: "A knowledge-base reference note.",
      tags: ["research"],
      frontmatter: {},
    });
    expect(() => svc.query({ text: "knowledge-base" })).not.toThrow();
    const results = svc.query({ text: "knowledge-base" });
    expect(results.map((r) => r.path)).toContain("notes/kb2.md");
  });

  it("text with double-quote does not throw in query()", () => {
    expect(() => svc.query({ text: 'foo "bar', tag: "programming" })).not.toThrow();
  });
});
