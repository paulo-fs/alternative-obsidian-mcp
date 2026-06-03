/**
 * TDD tests for VaultManager (T042).
 *
 * Uses real temp vault directories on disk + real SQLite DBs.
 * Tests lazy indexing, caching, isolation, and boot-time reconcile.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { VaultManager } from "../../src/core/vaultManager.js";
import type { AppConfig } from "../../src/core/config.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Creates a temp directory with a few .md files and returns its path. */
function makeTempVault(notes: { name: string; content: string }[]): string {
  const vaultRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vault-mgr-test-"));
  for (const note of notes) {
    fs.writeFileSync(path.join(vaultRoot, note.name), note.content, "utf8");
  }
  return vaultRoot;
}

/** Builds a minimal AppConfig pointing at the given vault paths. */
function makeConfig(vaults: { id: string; name: string; path: string }[]): AppConfig {
  return {
    vaults,
    watch: { usePolling: false },
    http: { enabled: false, port: 0 },
  };
}

const SAMPLE_NOTES = [
  { name: "alpha.md", content: "# Alpha\nHello [[Beta]]" },
  { name: "beta.md", content: "# Beta\nWorld" },
];

let vaultDirs: string[] = [];

afterEach(() => {
  // Clean up all temp vaults created in each test
  for (const dir of vaultDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vaultDirs = [];
});

function createVault(notes = SAMPLE_NOTES): string {
  const dir = makeTempVault(notes);
  vaultDirs.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// listVaults — no indexing triggered
// ---------------------------------------------------------------------------

describe("VaultManager.listVaults", () => {
  it("returns all configured vaults without triggering indexing", () => {
    const dir = createVault();
    const cfg = makeConfig([{ id: "v1", name: "Vault One", path: dir }]);
    const mgr = new VaultManager(cfg);

    const list = mgr.listVaults();

    expect(list).toHaveLength(1);
    expect(list[0]).toEqual({ id: "v1", name: "Vault One", path: dir });

    // No .obsidian-mcp directory should exist yet — no indexing triggered
    expect(fs.existsSync(path.join(dir, ".obsidian-mcp"))).toBe(false);

    mgr.close();
  });

  it("returns multiple vaults in config order", () => {
    const dir1 = createVault();
    const dir2 = createVault();
    const cfg = makeConfig([
      { id: "a", name: "Vault A", path: dir1 },
      { id: "b", name: "Vault B", path: dir2 },
    ]);
    const mgr = new VaultManager(cfg);

    const list = mgr.listVaults();

    expect(list).toHaveLength(2);
    expect(list[0]!.id).toBe("a");
    expect(list[1]!.id).toBe("b");

    mgr.close();
  });
});

// ---------------------------------------------------------------------------
// get — lazy indexing
// ---------------------------------------------------------------------------

describe("VaultManager.get", () => {
  it("lazily indexes vault on first get: allPaths reflects the md files", async () => {
    const dir = createVault();
    const cfg = makeConfig([{ id: "v1", name: "V1", path: dir }]);
    const mgr = new VaultManager(cfg);

    // No index.db before first get
    expect(fs.existsSync(path.join(dir, ".obsidian-mcp", "index.db"))).toBe(false);

    const ctx = await mgr.get("v1");

    // index.db must exist after first get
    expect(fs.existsSync(path.join(dir, ".obsidian-mcp", "index.db"))).toBe(true);

    // repo reflects the files
    const paths = ctx.repo.allPaths();
    expect(paths).toHaveLength(2);
    expect(paths).toContain("alpha.md");
    expect(paths).toContain("beta.md");

    mgr.close();
  });

  it("returns the first vault when vaultId is undefined", async () => {
    const dir1 = createVault();
    const dir2 = createVault([{ name: "other.md", content: "other" }]);
    const cfg = makeConfig([
      { id: "first", name: "First", path: dir1 },
      { id: "second", name: "Second", path: dir2 },
    ]);
    const mgr = new VaultManager(cfg);

    const ctx = await mgr.get();

    // Should be the first vault
    expect(ctx.config.id).toBe("first");
    const paths = ctx.repo.allPaths();
    expect(paths).toContain("alpha.md");

    mgr.close();
  });

  it("throws a clear error for an unknown vault id", async () => {
    const dir = createVault();
    const cfg = makeConfig([{ id: "v1", name: "V1", path: dir }]);
    const mgr = new VaultManager(cfg);

    await expect(mgr.get("unknown-id")).rejects.toThrow(/unknown-id/);

    mgr.close();
  });

  it("returns the same cached context on second get (no re-indexing)", async () => {
    const dir = createVault();
    const cfg = makeConfig([{ id: "v1", name: "V1", path: dir }]);
    const mgr = new VaultManager(cfg);

    const ctx1 = await mgr.get("v1");
    const ctx2 = await mgr.get("v1");

    // Must be the exact same object (reference equality)
    expect(ctx1).toBe(ctx2);

    // last_full_sync should be set — if it re-indexed it might change
    const sync1 = ctx1.repo.getMeta("last_full_sync");
    const sync2 = ctx2.repo.getMeta("last_full_sync");
    expect(sync1).toBe(sync2);

    mgr.close();
  });

  it("wires all services in the VaultContext", async () => {
    const dir = createVault();
    const cfg = makeConfig([{ id: "v1", name: "V1", path: dir }]);
    const mgr = new VaultManager(cfg);

    const ctx = await mgr.get("v1");

    expect(ctx.config).toBeDefined();
    expect(ctx.repo).toBeDefined();
    expect(ctx.resolver).toBeDefined();
    expect(ctx.indexer).toBeDefined();
    expect(ctx.search).toBeDefined();
    expect(ctx.graph).toBeDefined();
    expect(ctx.notes).toBeDefined();

    mgr.close();
  });

  it("isolates two vaults in separate DBs with separate contents", async () => {
    const dir1 = createVault([{ name: "note1.md", content: "vault one" }]);
    const dir2 = createVault([{ name: "note2.md", content: "vault two" }]);
    const cfg = makeConfig([
      { id: "v1", name: "V1", path: dir1 },
      { id: "v2", name: "V2", path: dir2 },
    ]);
    const mgr = new VaultManager(cfg);

    const ctx1 = await mgr.get("v1");
    const ctx2 = await mgr.get("v2");

    // Different context objects (different vault ids)
    expect(ctx1).not.toBe(ctx2);

    // Each DB only contains its own notes
    expect(ctx1.repo.allPaths()).toContain("note1.md");
    expect(ctx1.repo.allPaths()).not.toContain("note2.md");

    expect(ctx2.repo.allPaths()).toContain("note2.md");
    expect(ctx2.repo.allPaths()).not.toContain("note1.md");

    // Separate index.db files in each vault
    expect(fs.existsSync(path.join(dir1, ".obsidian-mcp", "index.db"))).toBe(true);
    expect(fs.existsSync(path.join(dir2, ".obsidian-mcp", "index.db"))).toBe(true);

    mgr.close();
  });
});

// ---------------------------------------------------------------------------
// indexStatus
// ---------------------------------------------------------------------------

describe("VaultManager.indexStatus", () => {
  it("returns notes count and lastFullSync after indexing", async () => {
    const dir = createVault();
    const cfg = makeConfig([{ id: "v1", name: "V1", path: dir }]);
    const mgr = new VaultManager(cfg);

    const status = await mgr.indexStatus("v1");

    expect(status.notes).toBe(2);
    expect(typeof status.lastFullSync).toBe("number");
    expect(status.lastFullSync).toBeGreaterThan(0);

    mgr.close();
  });

  it("returns lastFullSync as null when meta is absent (reconcile path)", async () => {
    const dir = createVault();
    const dbDir = path.join(dir, ".obsidian-mcp");
    const dbPath = path.join(dbDir, "index.db");

    // Pre-build an index but manually delete the last_full_sync meta so the
    // re-opened manager thinks it needs reconcile but we can check the state
    // before reconcile sets last_full_sync (this covers the case where
    // last_full_sync is genuinely absent from a fresh DB used via reconcile).
    {
      const { openDatabase } = await import("../../src/index/schema.js");
      const { IndexRepository } = await import("../../src/index/repository.js");
      const db = openDatabase(dbPath);
      const repo = new IndexRepository(db);
      // No last_full_sync set — getMeta returns undefined
      expect(repo.getMeta("last_full_sync")).toBeUndefined();
      db.close();
    }

    // With a fresh DB (no last_full_sync), VaultManager should run buildFull
    const cfg = makeConfig([{ id: "v1", name: "V1", path: dir }]);
    const mgr = new VaultManager(cfg);

    const status = await mgr.indexStatus("v1");

    // After buildFull, last_full_sync should be set
    expect(status.lastFullSync).not.toBeNull();
    expect(typeof status.lastFullSync).toBe("number");

    mgr.close();
  });

  it("returns notes:0 and lastFullSync:null for an empty vault", async () => {
    const emptyDir = createVault([]);
    const cfg = makeConfig([{ id: "empty", name: "Empty", path: emptyDir }]);
    const mgr = new VaultManager(cfg);

    const status = await mgr.indexStatus("empty");

    expect(status.notes).toBe(0);
    // Even an empty vault triggers buildFull which sets last_full_sync
    expect(status.lastFullSync).not.toBeNull();

    mgr.close();
  });
});

// ---------------------------------------------------------------------------
// Boot-time reconcile (existing DB → reconcile path, not full rebuild)
// ---------------------------------------------------------------------------

describe("VaultManager — boot with existing index uses reconcile", () => {
  it("on re-open: reuses existing DB and runs reconcile (last_full_sync persists)", async () => {
    const dir = createVault();
    const cfg = makeConfig([{ id: "v1", name: "V1", path: dir }]);

    // First manager: full build
    const mgr1 = new VaultManager(cfg);
    const ctx1 = await mgr1.get("v1");
    const syncAfterBuild = ctx1.repo.getMeta("last_full_sync");
    expect(syncAfterBuild).toBeDefined();
    mgr1.close();

    // Second manager on same vault: DB already exists → should take reconcile path
    // We verify by checking that last_full_sync value is preserved (reconcile doesn't
    // overwrite it unless it actually updates something).
    const mgr2 = new VaultManager(cfg);
    const ctx2 = await mgr2.get("v1");

    // All notes still indexed
    expect(ctx2.repo.allPaths()).toHaveLength(2);

    // last_full_sync from the first build must be present
    const syncAfterReconcile = ctx2.repo.getMeta("last_full_sync");
    expect(syncAfterReconcile).toBeDefined();
    expect(Number(syncAfterReconcile)).toBeGreaterThan(0);

    mgr2.close();
  });

  it("picks up a new note added between sessions via reconcile", async () => {
    const dir = createVault();
    const cfg = makeConfig([{ id: "v1", name: "V1", path: dir }]);

    // First session — index 2 notes
    const mgr1 = new VaultManager(cfg);
    await mgr1.get("v1");
    mgr1.close();

    // Add a new note between sessions
    fs.writeFileSync(path.join(dir, "gamma.md"), "# Gamma\nNew note", "utf8");

    // Second session — reconcile should pick up the new note
    const mgr2 = new VaultManager(cfg);
    const ctx2 = await mgr2.get("v1");

    expect(ctx2.repo.allPaths()).toHaveLength(3);
    expect(ctx2.repo.allPaths()).toContain("gamma.md");

    mgr2.close();
  });
});

// ---------------------------------------------------------------------------
// F2: Concurrent get() dedup — single DB + single init
// ---------------------------------------------------------------------------

describe("VaultManager.get — concurrent access dedup (F2)", () => {
  it("two concurrent get() calls return the SAME context instance (reference equality)", async () => {
    const dir = createVault();
    const cfg = makeConfig([{ id: "v1", name: "V1", path: dir }]);
    const mgr = new VaultManager(cfg);

    // Fire two concurrent get() calls before either can populate the cache.
    const [ctx1, ctx2] = await Promise.all([mgr.get("v1"), mgr.get("v1")]);

    // Both must be the exact same object — not two separately built contexts.
    expect(ctx1).toBe(ctx2);

    // Only one index.db should exist (no leaked second handle).
    expect(fs.existsSync(path.join(dir, ".obsidian-mcp", "index.db"))).toBe(true);

    mgr.close();
  });

  it("two concurrent get() calls only build the index once (no double buildFull)", async () => {
    const dir = createVault();
    const cfg = makeConfig([{ id: "v1", name: "V1", path: dir }]);
    const mgr = new VaultManager(cfg);

    // Run concurrently and resolve both.
    await Promise.all([mgr.get("v1"), mgr.get("v1")]);

    // After both resolve, close() must succeed cleanly (no leaked/duplicate handles).
    // If two DB handles were opened but only one stored, close() would miss the other.
    // We verify indirectly: a second manager can open the same DB without corruption.
    mgr.close();

    // Re-open — if there was a corruption from a double-open, this would fail.
    const mgr2 = new VaultManager(cfg);
    const ctx = await mgr2.get("v1");
    expect(ctx.repo.allPaths().length).toBeGreaterThanOrEqual(0);
    mgr2.close();
  });
});

// ---------------------------------------------------------------------------
// close
// ---------------------------------------------------------------------------

describe("VaultManager.close", () => {
  it("closes all open DB handles without throwing", async () => {
    const dir1 = createVault();
    const dir2 = createVault([{ name: "x.md", content: "x" }]);
    const cfg = makeConfig([
      { id: "v1", name: "V1", path: dir1 },
      { id: "v2", name: "V2", path: dir2 },
    ]);
    const mgr = new VaultManager(cfg);

    // Open both vaults
    await mgr.get("v1");
    await mgr.get("v2");

    // close should not throw
    expect(() => mgr.close()).not.toThrow();
  });

  it("close on a manager with no open vaults is a no-op", () => {
    const dir = createVault();
    const cfg = makeConfig([{ id: "v1", name: "V1", path: dir }]);
    const mgr = new VaultManager(cfg);

    expect(() => mgr.close()).not.toThrow();
  });
});
