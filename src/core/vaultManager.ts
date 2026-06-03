/**
 * VaultManager — lazy registry of per-vault contexts (T042).
 *
 * Responsibilities:
 *   - Exposes configured vault list without triggering any I/O (FR-26, NFR-2).
 *   - Lazily initialises a VaultContext on first get(): opens the SQLite DB,
 *     wires all services, and runs buildFull (no prior index) or reconcile
 *     (existing index) per the boot flow in design §6.
 *   - Caches contexts in a Map so subsequent get() is O(1) with no re-index.
 *   - Closes all DB handles on close().
 */

import * as path from "node:path";
import { openDatabase } from "../index/schema.js";
import { IndexRepository } from "../index/repository.js";
import { LinkResolver } from "../resolver/linkResolver.js";
import { Indexer } from "../index/indexer.js";
import { SearchService } from "../services/search.js";
import { GraphService } from "../services/graph.js";
import { NoteService } from "../services/note.js";
import type { AppConfig, VaultConfig } from "./config.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface VaultContext {
  config: VaultConfig;
  repo: IndexRepository;
  resolver: LinkResolver;
  indexer: Indexer;
  search: SearchService;
  graph: GraphService;
  notes: NoteService;
}

// ---------------------------------------------------------------------------
// VaultManager
// ---------------------------------------------------------------------------

export class VaultManager {
  private readonly config: AppConfig;

  /** Lazy cache: vaultId → fully wired VaultContext. */
  private readonly cache = new Map<string, VaultContext>();

  /**
   * F2: In-flight dedup — vaultId → promise of the ongoing init.
   * Concurrent get() calls before the cache is populated will share
   * this promise instead of each racing to open a second DB handle.
   * Once resolved, the entry is deleted and the cache takes over.
   */
  private readonly inflight = new Map<string, Promise<VaultContext>>();

  /**
   * Tracks open DB handles keyed by vaultId so close() can shut them all.
   * The DB instance lives inside the context but we keep a separate reference
   * because IndexRepository does not expose the raw DB handle.
   */
  private readonly dbs = new Map<string, import("better-sqlite3").Database>();

  constructor(config: AppConfig) {
    this.config = config;
  }

  // -------------------------------------------------------------------------
  // listVaults — pure config read, no I/O (FR-26, NFR-2 boot-instant)
  // -------------------------------------------------------------------------

  listVaults(): { id: string; name: string; path: string }[] {
    return this.config.vaults.map(({ id, name, path }) => ({ id, name, path }));
  }

  // -------------------------------------------------------------------------
  // get — lazy init + cache
  // -------------------------------------------------------------------------

  /**
   * Returns the VaultContext for the given vault id.
   * If vaultId is undefined, defaults to the first configured vault (FR-2).
   * On first access: opens the DB, wires services, runs buildFull or reconcile.
   * Subsequent calls return the cached context (no re-index).
   */
  async get(vaultId?: string): Promise<VaultContext> {
    const vaultCfg = this._resolveVault(vaultId);

    // Fast path: already fully initialised.
    const cached = this.cache.get(vaultCfg.id);
    if (cached) return cached;

    // F2: In-flight dedup — if another concurrent get() is already building
    // this vault, return its promise directly so both callers share ONE init.
    const existing = this.inflight.get(vaultCfg.id);
    if (existing) return existing;

    // --- First access: lazy init ---
    const initPromise = this._initVault(vaultCfg);
    this.inflight.set(vaultCfg.id, initPromise);

    try {
      const ctx = await initPromise;
      this.cache.set(vaultCfg.id, ctx);
      return ctx;
    } finally {
      // Always remove the in-flight entry so future calls use the cache.
      this.inflight.delete(vaultCfg.id);
    }
  }

  /** Performs the actual vault initialization (open DB, wire services, index). */
  private async _initVault(vaultCfg: import("./config.js").VaultConfig): Promise<VaultContext> {
    const dbPath = path.join(vaultCfg.path, ".obsidian-mcp", "index.db");
    const db = openDatabase(dbPath);
    this.dbs.set(vaultCfg.id, db);

    const repo = new IndexRepository(db);
    const resolver = new LinkResolver(repo);
    const indexer = new Indexer(repo, resolver, vaultCfg.path);
    const search = new SearchService(repo);
    const graph = new GraphService(repo);
    const notes = new NoteService(repo, indexer, resolver, vaultCfg.path);

    // Boot flow (design §6): full build if no prior sync, else reconcile delta.
    const lastSync = repo.getMeta("last_full_sync");
    if (!lastSync) {
      await indexer.buildFull();
    } else {
      await indexer.reconcile();
    }

    return {
      config: vaultCfg,
      repo,
      resolver,
      indexer,
      search,
      graph,
      notes,
    };
  }

  // -------------------------------------------------------------------------
  // indexStatus (FR-26)
  // -------------------------------------------------------------------------

  /**
   * Returns the number of indexed notes and the last full sync timestamp.
   * Triggers lazy get() so the vault is initialised first.
   */
  async indexStatus(vaultId: string): Promise<{ notes: number; lastFullSync: number | null }> {
    const ctx = await this.get(vaultId);
    const raw = ctx.repo.getMeta("last_full_sync");
    const lastFullSync = raw !== undefined ? Number(raw) || null : null;
    return {
      notes: ctx.repo.allPaths().length,
      lastFullSync,
    };
  }

  // -------------------------------------------------------------------------
  // close — shut down all open DB handles
  // -------------------------------------------------------------------------

  close(): void {
    for (const db of this.dbs.values()) {
      try {
        db.close();
      } catch {
        // Best-effort; ignore errors on close (e.g. already closed).
      }
    }
    this.dbs.clear();
    this.cache.clear();
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /** Resolves the VaultConfig for the given id (or the default). Throws if unknown. */
  private _resolveVault(vaultId?: string): VaultConfig {
    if (vaultId === undefined) {
      // FR-2: default = first registered vault
      const first = this.config.vaults[0];
      if (!first) throw new Error("VaultManager: no vaults configured");
      return first;
    }

    const found = this.config.vaults.find((v) => v.id === vaultId);
    if (!found) {
      throw new Error(
        `VaultManager: unknown vault id "${vaultId}". ` +
        `Configured ids: ${this.config.vaults.map((v) => v.id).join(", ")}`
      );
    }
    return found;
  }
}
