import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const SCHEMA_VERSION = 1;

/**
 * Opens the SQLite database at dbPath (creates parent dirs if needed),
 * sets WAL + busy_timeout pragmas, runs initSchema, and checks/stores schema_version.
 */
export function openDatabase(dbPath: string): Database.Database {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);

  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");

  initSchema(db);
  ensureSchemaVersion(db);

  return db;
}

/**
 * Idempotently creates all tables and indexes defined in design §3.
 * Safe to call multiple times (uses IF NOT EXISTS throughout).
 */
export function initSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notes (
      path        TEXT PRIMARY KEY,
      title       TEXT,
      mtime       INTEGER,
      frontmatter TEXT,
      body        TEXT      -- stored for getNote round-trip; also indexed in notes_fts
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
      path UNINDEXED,
      title,
      body,
      tokenize = 'porter unicode61'
    );

    CREATE TABLE IF NOT EXISTS links (
      src      TEXT,
      dst_raw  TEXT,    -- raw wikilink text as written e.g. [[Target]]
      target   TEXT,    -- parsed link target e.g. Target
      dst_path TEXT,    -- resolved path (NULL = broken)
      type     TEXT,
      heading  TEXT,
      block    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_links_dst ON links(dst_path);
    CREATE INDEX IF NOT EXISTS idx_links_src ON links(src);

    CREATE TABLE IF NOT EXISTS tags (
      tag  TEXT,
      path TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_tags_tag ON tags(tag);

    CREATE TABLE IF NOT EXISTS aliases (
      alias TEXT,
      path  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_aliases_alias ON aliases(alias COLLATE NOCASE);

    CREATE TABLE IF NOT EXISTS meta (
      key   TEXT PRIMARY KEY,
      value TEXT
    );
  `);
}

/**
 * Reads meta.schema_version; if absent (fresh DB) sets it to SCHEMA_VERSION.
 * If the stored version > SCHEMA_VERSION, the DB was created by newer software — throw.
 * If the stored version < SCHEMA_VERSION with no migration path defined — throw.
 * Only writes the version row when the DB is fresh (no prior version row).
 */
function ensureSchemaVersion(db: Database.Database): void {
  const row = db
    .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
    .get() as { value: string } | undefined;

  if (!row) {
    // Fresh database — set version and return.
    db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(
      String(SCHEMA_VERSION)
    );
    return;
  }

  const current = Number(row.value);

  if (current === SCHEMA_VERSION) {
    return; // Already at the expected version.
  }

  if (current > SCHEMA_VERSION) {
    throw new Error(
      `Database schema version ${current} was created by newer software (current: ${SCHEMA_VERSION}). ` +
      "Upgrade the application or use a compatible database."
    );
  }

  // current < SCHEMA_VERSION — migration scaffold.
  // Add cases here when migrations are defined:
  // switch (current) {
  //   case 1: migrateV1toV2(db); // falls through
  //   case 2: migrateV2toV3(db);
  // }
  throw new Error(
    `No migration path from schema version ${current} to ${SCHEMA_VERSION}. ` +
    "Manual upgrade required."
  );
}
