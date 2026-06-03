import * as fs from "node:fs";
import * as path from "node:path";
import { splitNote } from "../parsers/frontmatter.js";
import { extractMetadata } from "../parsers/extractor.js";
import { safeJoin } from "../core/pathGuard.js";
import type { IndexRepository } from "../index/repository.js";
import type { LinkRow, NoteRecord } from "../index/repository.js";
import type { LinkResolver } from "../resolver/linkResolver.js";

// Directories to skip when walking the vault (checked against the entry name).
const SKIP_DIRS = new Set([".obsidian", ".obsidian-mcp", ".git", "node_modules"]);

// Yield to the event loop between index batches so the adapter stays responsive.
const BATCH_SIZE = 100;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Normalises a filesystem path to vault-relative form with '/' separators.
 * On POSIX this is a no-op; on Windows it converts backslashes.
 */
function toRelPath(absVaultRoot: string, absFilePath: string): string {
  const rel = path.relative(absVaultRoot, absFilePath);
  return rel.split(path.sep).join("/");
}

/**
 * Recursively collects all .md file paths under `dir`, skipping
 * hidden directories (starting with '.') and the explicit SKIP_DIRS list.
 *
 * Symlink handling (FX4):
 *   - Symlinked entries are resolved via fs.realpathSync.
 *   - The realpath must start with vaultRoot to be followed / indexed.
 *   - Visited realpaths are tracked to prevent symlink-loop recursion.
 */
function collectMdFiles(
  dir: string,
  vaultRoot: string,
  visited: Set<string> = new Set()
): string[] {
  const results: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // Unreadable directory — skip gracefully.
    return results;
  }

  for (const entry of entries) {
    const name = entry.name;
    const absEntry = path.join(dir, name);

    if (entry.isSymbolicLink()) {
      // Resolve the symlink and check vault containment.
      let real: string;
      try {
        real = fs.realpathSync(absEntry);
      } catch {
        // Dangling or unresolvable symlink — skip.
        continue;
      }

      // Only follow symlinks that stay inside the vault.
      if (!real.startsWith(vaultRoot + path.sep) && real !== vaultRoot) continue;

      // Guard against recursion loops.
      if (visited.has(real)) continue;
      visited.add(real);

      let realStat: fs.Stats;
      try {
        realStat = fs.statSync(real);
      } catch {
        continue;
      }

      if (realStat.isDirectory()) {
        const realName = path.basename(real);
        if (realName.startsWith(".") || SKIP_DIRS.has(realName)) continue;
        results.push(...collectMdFiles(absEntry, vaultRoot, visited));
      } else if (realStat.isFile() && name.endsWith(".md")) {
        results.push(toRelPath(vaultRoot, absEntry));
      }
      continue;
    }

    if (entry.isDirectory()) {
      // Skip dotfiles and explicit skip list.
      if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
      results.push(...collectMdFiles(absEntry, vaultRoot, visited));
    } else if (entry.isFile() && name.endsWith(".md")) {
      results.push(toRelPath(vaultRoot, absEntry));
    }
  }

  return results;
}

/**
 * Derives the aliases array from a frontmatter value.
 * Accepts a string or an array of strings; returns [] for anything else.
 */
function normaliseAliases(raw: unknown): string[] {
  if (typeof raw === "string") return raw.length > 0 ? [raw] : [];
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string");
  }
  return [];
}

export class Indexer {
  private readonly repo: IndexRepository;
  private readonly resolver: LinkResolver;
  private readonly vaultRoot: string;

  constructor(repo: IndexRepository, resolver: LinkResolver, vaultRoot: string) {
    this.repo = repo;
    this.resolver = resolver;
    // Resolve the vault root to its canonical form once so safeJoin works correctly.
    this.vaultRoot = fs.realpathSync(vaultRoot);
  }

  /**
   * Reads, parses, and upserts a single note identified by its vault-relative path.
   * Links are stored with dstPath=null; call resolveAll() to populate them.
   * Throws if the file cannot be read (propagates fs errors).
   */
  indexNote(relPath: string): void {
    const absPath = safeJoin(this.vaultRoot, relPath);
    const raw = fs.readFileSync(absPath, "utf8");
    const stat = fs.statSync(absPath);

    const { frontmatterObj, body } = splitNote(raw);
    const { links: parsedLinks, tags } = extractMetadata(body, frontmatterObj);

    // Derive title: frontmatter.title if it's a string, else basename without .md.
    const fmTitle = frontmatterObj["title"];
    const title =
      typeof fmTitle === "string" && fmTitle.length > 0
        ? fmTitle
        : path.basename(relPath, ".md");

    const aliases = normaliseAliases(frontmatterObj["aliases"]);

    const links: LinkRow[] = parsedLinks.map((l) => ({
      raw: l.raw,
      target: l.target,
      dstPath: null,
      type: l.embed ? "embed" : "wikilink",
      heading: l.heading,
      block: l.block,
    }));

    const record: NoteRecord = {
      path: relPath,
      title,
      mtime: Math.floor(stat.mtimeMs),
      frontmatter: frontmatterObj,
      body,
      links,
      tags,
      aliases,
    };

    this.repo.upsertNote(record);
  }

  /**
   * Returns true if a full index build is currently in progress.
   * Reads the `indexing` flag from the meta table (FX2).
   */
  isIndexing(): boolean {
    return this.repo.getMeta("indexing") === "1";
  }

  /**
   * Refreshes the resolver's internal maps and then recomputes dst_path for
   * every link row in the database.  This is the global link-resolution pass:
   * it un-breaks links whose targets were just indexed and breaks links whose
   * targets were just deleted.
   */
  resolveAll(): void {
    this.resolver.refresh();
    for (const row of this.repo.allLinkRows()) {
      const resolved = this.resolver.resolve(row.target, row.src);
      this.repo.setLinkDst(row.id, resolved);
    }
  }

  /**
   * Walks the entire vault, indexes every .md file in batches (to avoid
   * blocking the event loop), then runs resolveAll().
   *
   * FX1: writes meta('last_full_sync', epoch-ms) at completion.
   * FX2: sets meta('indexing','1') at start; clears to '0' in finally.
   */
  async buildFull(): Promise<void> {
    // FX2: signal that a full index is running (multi-process lock hint).
    this.repo.setMeta("indexing", "1");
    try {
      const allPaths = collectMdFiles(this.vaultRoot, this.vaultRoot);

      for (let i = 0; i < allPaths.length; i += BATCH_SIZE) {
        const batch = allPaths.slice(i, i + BATCH_SIZE);
        for (const relPath of batch) {
          try {
            this.indexNote(relPath);
          } catch (err) {
            // Log and continue; a single unreadable file should not abort a full build.
            console.error(`[Indexer] skipping ${relPath}:`, err);
          }
        }
        // Yield between batches to keep the event loop responsive (design §7).
        if (i + BATCH_SIZE < allPaths.length) {
          await yieldToEventLoop();
        }
      }

      this.resolveAll();

      // FX1: record the completion timestamp for FR-26 contract.
      this.repo.setMeta("last_full_sync", String(Date.now()));
    } finally {
      // FX2: always clear the indexing flag, even on error.
      this.repo.setMeta("indexing", "0");
    }
  }

  /**
   * For each supplied vault-relative path:
   *   - If the file exists on disk → indexNote (re-index / add).
   *   - If the file is absent from disk → deleteNote (remove).
   *
   * FX3: Instead of a full resolveAll(), scopes resolution to:
   *   (a) links originating FROM the changed notes, and
   *   (b) links whose target basename matches any changed note's basename
   *       (so inbound links are un-broken when a target is added, or broken
   *        when a target is deleted).
   * resolver.refresh() runs first so maps reflect the new/removed notes.
   */
  async reindexIncremental(relPaths: string[]): Promise<void> {
    for (const relPath of relPaths) {
      let exists = false;
      try {
        const absPath = safeJoin(this.vaultRoot, relPath);
        fs.accessSync(absPath);
        exists = true;
      } catch {
        exists = false;
      }

      if (exists) {
        try {
          this.indexNote(relPath);
        } catch (err) {
          console.error(`[Indexer] reindexIncremental: error indexing ${relPath}:`, err);
        }
      } else {
        this.repo.deleteNote(relPath);
      }
    }

    // FX3: Scoped resolution — refresh resolver maps first, then re-resolve
    // only the rows that could be affected by the changed set.
    this.resolver.refresh();

    // Collect (a) links from changed notes and (b) inbound links whose target
    // basename matches a changed note's basename.
    const changedSet = new Set(relPaths);
    const changedBasenames = relPaths.map((p) => path.basename(p, ".md"));

    // (a) Outgoing links from changed notes (src in changedSet)
    const outboundRows = this.repo.allLinkRows().filter((r) => changedSet.has(r.src));

    // (b) Inbound link rows whose target could match a changed note by basename
    const inboundRows = this.repo.linkRowsByTargets(changedBasenames);

    // Merge, deduplicate by row id
    const seen = new Set<number>();
    const rowsToResolve: { id: number; src: string; target: string }[] = [];
    for (const row of [...outboundRows, ...inboundRows]) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        rowsToResolve.push(row);
      }
    }

    for (const row of rowsToResolve) {
      const resolved = this.resolver.resolve(row.target, row.src);
      this.repo.setLinkDst(row.id, resolved);
    }
  }

  /**
   * Boot-time reconciliation: diffs the in-memory mtime catalog against disk.
   *
   * - Path on disk not in catalog, or disk mtime > stored mtime → indexNote.
   * - Path in catalog but missing on disk → deleteNote.
   * Then runs resolveAll().
   */
  async reconcile(): Promise<void> {
    const catalog = this.repo.mtimeCatalog();
    const diskPaths = collectMdFiles(this.vaultRoot, this.vaultRoot);

    const toIndex: string[] = [];
    const toDelete: string[] = [];

    // Check all disk files against the catalog.
    for (const relPath of diskPaths) {
      const storedMtime = catalog.get(relPath);
      if (storedMtime === undefined) {
        // New file not yet indexed.
        toIndex.push(relPath);
      } else {
        // Compare disk mtime with stored mtime.
        try {
          const absPath = safeJoin(this.vaultRoot, relPath);
          const diskMtime = Math.floor(fs.statSync(absPath).mtimeMs);
          if (diskMtime > storedMtime) {
            toIndex.push(relPath);
          }
        } catch {
          // File disappeared between collectMdFiles and now — treat as deleted.
          toDelete.push(relPath);
        }
      }
    }

    // Catalog entries with no corresponding disk file.
    const diskSet = new Set(diskPaths);
    for (const catalogPath of catalog.keys()) {
      if (!diskSet.has(catalogPath)) {
        toDelete.push(catalogPath);
      }
    }

    // Apply changes.
    for (const relPath of toIndex) {
      try {
        this.indexNote(relPath);
      } catch (err) {
        console.error(`[Indexer] reconcile: error indexing ${relPath}:`, err);
      }
    }

    for (const relPath of toDelete) {
      this.repo.deleteNote(relPath);
    }

    this.resolveAll();
  }
}
