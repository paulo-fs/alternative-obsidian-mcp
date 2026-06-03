import type Database from "better-sqlite3";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface LinkRow {
  raw: string;
  target: string;
  dstPath: string | null;
  type: "wikilink" | "embed";
  heading?: string;
  block?: string;
}

export interface NoteRecord {
  path: string;           // vault-relative, '/' separator
  title: string;
  mtime: number;          // ms
  frontmatter: Record<string, unknown>;
  body: string;           // for FTS
  links: LinkRow[];
  tags: string[];
  aliases: string[];
}

export interface SearchHit {
  path: string;
  title: string;
  score: number;
  snippet: string;
}

// ---------------------------------------------------------------------------
// Raw DB row shapes returned by better-sqlite3
// ---------------------------------------------------------------------------

interface NoteRow {
  path: string;
  title: string;
  mtime: number;
  frontmatter: string;
  body: string;
}

interface LinkDbRow {
  src: string;
  dst_raw: string;
  target: string;
  dst_path: string | null;
  type: string;
  heading: string | null;
  block: string | null;
}

interface TagRow { path: string }
interface TagValueRow { tag: string }
interface AliasRow { alias: string }
interface AllAliasRow { alias: string; path: string }
interface PathRow { path: string }
interface MtimeRow { path: string; mtime: number }
interface FtsRow { path: string; title: string; score: number; snippet: string }
interface BrokenRow { src: string; dst_raw: string }

// ---------------------------------------------------------------------------
// IndexRepository
// ---------------------------------------------------------------------------

export class IndexRepository {
  private readonly db: Database.Database;

  // Prepared statements (created once, reused)
  private readonly stmts: {
    // notes
    upsertNoteRow: Database.Statement;
    deleteNoteRow: Database.Statement;
    getNoteRow: Database.Statement;
    // fts
    upsertFts: Database.Statement;
    deleteFts: Database.Statement;
    // links
    deleteLinks: Database.Statement;
    insertLink: Database.Statement;
    // tags
    deleteTags: Database.Statement;
    insertTag: Database.Statement;
    // aliases
    deleteAliases: Database.Statement;
    insertAlias: Database.Statement;
    // queries
    getLinks: Database.Statement;
    getTags: Database.Statement;
    getAliases: Database.Statement;
    backlinks: Database.Statement;
    outgoing: Database.Statement;
    brokenLinks: Database.Statement;
    byTag: Database.Statement;
    allPaths: Database.Statement;
    allAliasRows: Database.Statement;
    mtimeCatalog: Database.Statement;
    allLinkRowsStmt: Database.Statement;
    setLinkDstStmt: Database.Statement;
    // meta
    setMetaStmt: Database.Statement;
    getMetaStmt: Database.Statement;
  };

  private readonly _upsertNote: (rec: NoteRecord) => void;
  private readonly _deleteNote: (path: string) => void;

  constructor(db: Database.Database) {
    this.db = db;

    this.stmts = {
      // notes table
      upsertNoteRow: db.prepare(
        `INSERT INTO notes (path, title, mtime, frontmatter, body)
         VALUES (@path, @title, @mtime, @frontmatter, @body)
         ON CONFLICT(path) DO UPDATE SET
           title       = excluded.title,
           mtime       = excluded.mtime,
           frontmatter = excluded.frontmatter,
           body        = excluded.body`
      ),
      deleteNoteRow: db.prepare("DELETE FROM notes WHERE path = ?"),
      getNoteRow: db.prepare("SELECT path, title, mtime, frontmatter, body FROM notes WHERE path = ?"),

      // fts (content table approach: delete+insert for update)
      upsertFts: db.prepare(
        "INSERT INTO notes_fts (path, title, body) VALUES (?, ?, ?)"
      ),
      // FTS5 delete: match by path (UNINDEXED column, so use rowid trick via notes_fts match)
      deleteFts: db.prepare(
        "DELETE FROM notes_fts WHERE path = ?"
      ),

      // links
      deleteLinks: db.prepare("DELETE FROM links WHERE src = ?"),
      insertLink: db.prepare(
        `INSERT INTO links (src, dst_raw, target, dst_path, type, heading, block)
         VALUES (@src, @dst_raw, @target, @dst_path, @type, @heading, @block)`
      ),

      // tags
      deleteTags: db.prepare("DELETE FROM tags WHERE path = ?"),
      insertTag: db.prepare("INSERT INTO tags (tag, path) VALUES (?, ?)"),

      // aliases
      deleteAliases: db.prepare("DELETE FROM aliases WHERE path = ?"),
      insertAlias: db.prepare("INSERT INTO aliases (alias, path) VALUES (?, ?)"),

      // getNote sub-queries
      getLinks: db.prepare(
        "SELECT src, dst_raw, target, dst_path, type, heading, block FROM links WHERE src = ?"
      ),
      getTags: db.prepare("SELECT tag FROM tags WHERE path = ?"),
      getAliases: db.prepare("SELECT alias FROM aliases WHERE path = ?"),

      // relationship queries
      backlinks: db.prepare(
        "SELECT DISTINCT src FROM links WHERE dst_path = ?"
      ),
      outgoing: db.prepare(
        "SELECT src, dst_raw, target, dst_path, type, heading, block FROM links WHERE src = ?"
      ),
      brokenLinks: db.prepare(
        "SELECT src, dst_raw FROM links WHERE dst_path IS NULL"
      ),
      byTag: db.prepare(
        "SELECT path FROM tags WHERE tag = ?"
      ),
      allPaths: db.prepare("SELECT path FROM notes"),
      allAliasRows: db.prepare("SELECT alias, path FROM aliases"),
      mtimeCatalog: db.prepare("SELECT path, mtime FROM notes"),
      allLinkRowsStmt: db.prepare("SELECT rowid AS id, src, target FROM links"),
      setLinkDstStmt: db.prepare("UPDATE links SET dst_path = ? WHERE rowid = ?"),
      // meta
      setMetaStmt: db.prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ),
      getMetaStmt: db.prepare("SELECT value FROM meta WHERE key = ?"),
    };

    // Wrap upsert in a transaction: atomically replaces notes+fts+links+tags+aliases for the path.
    this._upsertNote = db.transaction((rec: NoteRecord) => {
      // 1. Upsert notes table row
      this.stmts.upsertNoteRow.run({
        path: rec.path,
        title: rec.title,
        mtime: rec.mtime,
        frontmatter: JSON.stringify(rec.frontmatter),
        body: rec.body,
      });

      // 2. Replace FTS row (delete then insert to avoid duplicate content)
      this.stmts.deleteFts.run(rec.path);
      this.stmts.upsertFts.run(rec.path, rec.title, rec.body);

      // 3. Replace links
      this.stmts.deleteLinks.run(rec.path);
      for (const link of rec.links) {
        this.stmts.insertLink.run({
          src: rec.path,
          dst_raw: link.raw,
          target: link.target,
          dst_path: link.dstPath ?? null,
          type: link.type,
          heading: link.heading ?? null,
          block: link.block ?? null,
        });
      }

      // 4. Replace tags
      this.stmts.deleteTags.run(rec.path);
      for (const tag of rec.tags) {
        this.stmts.insertTag.run(tag, rec.path);
      }

      // 5. Replace aliases
      this.stmts.deleteAliases.run(rec.path);
      for (const alias of rec.aliases) {
        this.stmts.insertAlias.run(alias, rec.path);
      }
    });

    // Wrap delete in a transaction: atomically removes from all tables.
    this._deleteNote = db.transaction((path: string) => {
      this.stmts.deleteNoteRow.run(path);
      this.stmts.deleteFts.run(path);
      this.stmts.deleteLinks.run(path);
      this.stmts.deleteTags.run(path);
      this.stmts.deleteAliases.run(path);
    });
  }

  // -------------------------------------------------------------------------
  // Write operations
  // -------------------------------------------------------------------------

  /** Atomically upserts note+fts+links+tags+aliases; replaces all prior rows for path. */
  upsertNote(rec: NoteRecord): void {
    this._upsertNote(rec);
  }

  /** Atomically removes path from ALL tables. No-op if path does not exist. */
  deleteNote(path: string): void {
    this._deleteNote(path);
  }

  // -------------------------------------------------------------------------
  // Read operations
  // -------------------------------------------------------------------------

  getNote(path: string): NoteRecord | undefined {
    const row = this.stmts.getNoteRow.get(path) as NoteRow | undefined;
    if (!row) return undefined;

    const linkRows = this.stmts.getLinks.all(path) as LinkDbRow[];
    const links: LinkRow[] = linkRows.map((l) => ({
      raw: l.dst_raw,
      target: l.target,
      dstPath: l.dst_path,
      type: l.type as "wikilink" | "embed",
      heading: l.heading ?? undefined,
      block: l.block ?? undefined,
    }));

    const tagRows = this.stmts.getTags.all(path) as TagValueRow[];
    const tags = tagRows.map((r) => r.tag);

    const aliasRows = this.stmts.getAliases.all(path) as AliasRow[];
    const aliases = aliasRows.map((r) => r.alias);

    let frontmatter: Record<string, unknown>;
    try {
      frontmatter = JSON.parse(row.frontmatter) as Record<string, unknown>;
    } catch {
      frontmatter = {};
    }

    return {
      path: row.path,
      title: row.title,
      mtime: row.mtime,
      frontmatter,
      body: row.body ?? "",
      links,
      tags,
      aliases,
    };
  }

  /** Returns distinct source paths that link to the given path. */
  backlinks(path: string): string[] {
    return (this.stmts.backlinks.all(path) as { src: string }[]).map((r) => r.src);
  }

  /** Returns all link rows where src equals path. */
  outgoing(path: string): LinkRow[] {
    return (this.stmts.outgoing.all(path) as LinkDbRow[]).map((l) => ({
      raw: l.dst_raw,
      target: l.target,
      dstPath: l.dst_path,
      type: l.type as "wikilink" | "embed",
      heading: l.heading ?? undefined,
      block: l.block ?? undefined,
    }));
  }

  /** Returns all links where dst_path IS NULL (unresolved / broken). */
  brokenLinks(): { src: string; dstRaw: string }[] {
    return (this.stmts.brokenLinks.all() as BrokenRow[]).map((r) => ({
      src: r.src,
      dstRaw: r.dst_raw,
    }));
  }

  /** Returns paths that have the given tag. */
  byTag(tag: string): string[] {
    return (this.stmts.byTag.all(tag) as TagRow[]).map((r) => r.path);
  }

  /**
   * Returns paths where json_extract(frontmatter,'$.'+key) = value.
   * Uses SQLite's json_extract for JSON column lookups.
   */
  byFrontmatter(key: string, value: unknown): string[] {
    const rows = this.db
      .prepare(
        `SELECT path FROM notes WHERE json_extract(frontmatter, '$.' || ?) = ?`
      )
      .all(key, value) as PathRow[];
    return rows.map((r) => r.path);
  }

  /**
   * BM25-ranked full-text search.
   * Lower bm25 = more relevant; returned as-is per contract.
   * snippet() highlights column 2 (body) with «» markers.
   */
  ftsSearch(query: string, limit: number): SearchHit[] {
    const rows = this.db
      .prepare(
        `SELECT path, title, bm25(notes_fts) AS score,
                snippet(notes_fts, 2, '«', '»', '…', 12) AS snippet
         FROM notes_fts
         WHERE notes_fts MATCH ?
         ORDER BY score
         LIMIT ?`
      )
      .all(query, limit) as FtsRow[];

    return rows.map((r) => ({
      path: r.path,
      title: r.title,
      score: r.score,
      snippet: r.snippet,
    }));
  }

  /** Returns all indexed paths. */
  allPaths(): string[] {
    return (this.stmts.allPaths.all() as PathRow[]).map((r) => r.path);
  }

  /** Returns all alias rows across all notes: {alias, path}[]. */
  allAliases(): { alias: string; path: string }[] {
    return this.stmts.allAliasRows.all() as AllAliasRow[];
  }

  /** Returns a Map of path → mtime for stale-check purposes. */
  mtimeCatalog(): Map<string, number> {
    const rows = this.stmts.mtimeCatalog.all() as MtimeRow[];
    const map = new Map<string, number>();
    for (const r of rows) {
      map.set(r.path, r.mtime);
    }
    return map;
  }

  /** Returns all link rows with their rowid, src path, and target string. */
  allLinkRows(): { id: number; src: string; target: string }[] {
    return this.stmts.allLinkRowsStmt.all() as { id: number; src: string; target: string }[];
  }

  /** Updates the dst_path for the link row identified by rowid. */
  setLinkDst(id: number, dstPath: string | null): void {
    this.stmts.setLinkDstStmt.run(dstPath, id);
  }

  // -------------------------------------------------------------------------
  // Meta key-value store (table `meta`)
  // -------------------------------------------------------------------------

  /** Upserts a key/value pair in the meta table. */
  setMeta(key: string, value: string): void {
    this.stmts.setMetaStmt.run(key, value);
  }

  /** Returns the stored string value for the given key, or undefined if absent. */
  getMeta(key: string): string | undefined {
    const row = this.stmts.getMetaStmt.get(key) as { value: string } | undefined;
    return row?.value;
  }

  // -------------------------------------------------------------------------
  // Scoped link-row queries for incremental resolve (FX3)
  // -------------------------------------------------------------------------

  /**
   * Returns all link rows whose `target` basename (case-insensitive, no .md)
   * matches one of the given basenames. Used to scope incremental resolution
   * to only the rows that could be affected by a set of changed notes.
   */
  linkRowsByTargets(basenames: string[]): { id: number; src: string; target: string }[] {
    if (basenames.length === 0) return [];
    // Normalise for case-insensitive match (targets are stored without .md suffix).
    const lower = basenames.map((b) => b.replace(/\.md$/i, "").toLowerCase());
    const rows = this.stmts.allLinkRowsStmt.all() as { id: number; src: string; target: string }[];
    return rows.filter((r) => lower.includes(r.target.toLowerCase()));
  }
}
