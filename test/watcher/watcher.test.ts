import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { VaultWatcher } from "../../src/watcher/watcher.js";
import type { Indexer } from "../../src/index/indexer.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTempVault(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "watcher-test-"));
}

function writeFile(vaultRoot: string, relPath: string, content = "# test\n"): void {
  const abs = path.join(vaultRoot, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function makeStubIndexer(): Indexer {
  return {
    reindexIncremental: vi.fn().mockResolvedValue(undefined),
  } as unknown as Indexer;
}

/**
 * Small settle delay after chokidar emits 'ready'.
 * On macOS, FSEvents registrations can take a moment to become active
 * even after the 'ready' event fires; without this, rapid writes immediately
 * after start() can be missed under parallel-test load.
 */
function settleMs(ms = 100): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Polls `condition` up to `timeoutMs`, checking every `intervalMs`.
 * Throws if the condition is never satisfied within the timeout.
 *
 * Default timeout is generous (10s) because FS-watcher tests are timing-sensitive:
 * macOS FSEvents can batch/delay notifications when the system is under load.
 */
async function waitFor(
  condition: () => boolean,
  timeoutMs = 10000,
  intervalMs = 50
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor: condition not met within ${timeoutMs}ms`);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("VaultWatcher", () => {
  let vaultRoot: string;
  let indexer: Indexer;
  let watcher: VaultWatcher;

  beforeEach(() => {
    vaultRoot = makeTempVault();
    indexer = makeStubIndexer();
  });

  afterEach(async () => {
    if (watcher) {
      await watcher.stop();
    }
    fs.rmSync(vaultRoot, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // Basic: add
  // -------------------------------------------------------------------------

  it("triggers reindexIncremental when a new .md file is added", async () => {
    // Use very short debounce + disable awaitWriteFinish to keep tests fast.
    watcher = new VaultWatcher(vaultRoot, indexer, { debounceMs: 50, stabilityThresholdMs: 0 });
    await watcher.start();
    await settleMs(); // allow FSEvents registration to fully activate

    writeFile(vaultRoot, "new-note.md");

    await waitFor(() => (indexer.reindexIncremental as ReturnType<typeof vi.fn>).mock.calls.length > 0);

    const calls = (indexer.reindexIncremental as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const paths: string[] = calls.flat(2);
    expect(paths).toContain("new-note.md");
  });

  // -------------------------------------------------------------------------
  // Basic: change
  // -------------------------------------------------------------------------

  it("triggers reindexIncremental when a .md file is changed", async () => {
    // Pre-create the file so chokidar sees a change (not an add).
    writeFile(vaultRoot, "existing.md");

    watcher = new VaultWatcher(vaultRoot, indexer, { debounceMs: 50, stabilityThresholdMs: 0 });
    await watcher.start();
    await settleMs();

    // Overwrite — triggers 'change'.
    writeFile(vaultRoot, "existing.md", "# updated\n");

    await waitFor(() => (indexer.reindexIncremental as ReturnType<typeof vi.fn>).mock.calls.length > 0);

    const paths: string[] = (indexer.reindexIncremental as ReturnType<typeof vi.fn>).mock.calls.flat(2);
    expect(paths).toContain("existing.md");
  });

  // -------------------------------------------------------------------------
  // Basic: unlink
  // -------------------------------------------------------------------------

  it("triggers reindexIncremental when a .md file is deleted", async () => {
    writeFile(vaultRoot, "to-delete.md");

    watcher = new VaultWatcher(vaultRoot, indexer, { debounceMs: 50, stabilityThresholdMs: 0 });
    await watcher.start();
    await settleMs();

    fs.unlinkSync(path.join(vaultRoot, "to-delete.md"));

    await waitFor(() => (indexer.reindexIncremental as ReturnType<typeof vi.fn>).mock.calls.length > 0);

    const paths: string[] = (indexer.reindexIncremental as ReturnType<typeof vi.fn>).mock.calls.flat(2);
    expect(paths).toContain("to-delete.md");
  });

  // -------------------------------------------------------------------------
  // Debounce: burst of writes coalesced into a single call
  // -------------------------------------------------------------------------

  it("coalesces a burst of rapid writes into ONE reindexIncremental call with all paths", async () => {
    // F7: Use a longer debounce (500ms) so FSEvents batching under load can't split
    // the burst into 2 calls. Post-wait margin is 2× the debounce to be confident.
    watcher = new VaultWatcher(vaultRoot, indexer, { debounceMs: 500, stabilityThresholdMs: 0 });
    await watcher.start();
    await settleMs();

    // Write 3 files in quick succession — should be within the debounce window.
    writeFile(vaultRoot, "burst-a.md");
    writeFile(vaultRoot, "burst-b.md");
    writeFile(vaultRoot, "burst-c.md");

    // Wait for at least one call.
    await waitFor(
      () => (indexer.reindexIncremental as ReturnType<typeof vi.fn>).mock.calls.length > 0,
      15000 // generous timeout: FSEvents under load can delay notifications
    );

    // Give 1× the debounce of extra time to confirm no second call fires.
    await new Promise((r) => setTimeout(r, 500));

    const calls = (indexer.reindexIncremental as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.length).toBe(1);

    const allPaths: string[] = calls[0][0];
    expect(allPaths).toContain("burst-a.md");
    expect(allPaths).toContain("burst-b.md");
    expect(allPaths).toContain("burst-c.md");
  });

  // -------------------------------------------------------------------------
  // Ignore: .obsidian/ directory
  // -------------------------------------------------------------------------

  it("ignores .md files under .obsidian/", async () => {
    watcher = new VaultWatcher(vaultRoot, indexer, { debounceMs: 50, stabilityThresholdMs: 0 });
    await watcher.start();
    await settleMs();

    writeFile(vaultRoot, ".obsidian/config.md");

    // Give chokidar time to react if it incorrectly fires.
    await new Promise((r) => setTimeout(r, 400));

    expect((indexer.reindexIncremental as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Ignore: non-.md files
  // -------------------------------------------------------------------------

  it("ignores non-.md files", async () => {
    watcher = new VaultWatcher(vaultRoot, indexer, { debounceMs: 50, stabilityThresholdMs: 0 });
    await watcher.start();
    await settleMs();

    writeFile(vaultRoot, "image.png", "fake-binary");
    writeFile(vaultRoot, "data.json", "{}");

    await new Promise((r) => setTimeout(r, 400));

    expect((indexer.reindexIncremental as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });

  // -------------------------------------------------------------------------
  // usePolling option
  // -------------------------------------------------------------------------

  it("works correctly with usePolling: true", async () => {
    watcher = new VaultWatcher(vaultRoot, indexer, { debounceMs: 100, usePolling: true, stabilityThresholdMs: 0 });
    await watcher.start();
    await settleMs();

    writeFile(vaultRoot, "polled.md");

    await waitFor(
      () => (indexer.reindexIncremental as ReturnType<typeof vi.fn>).mock.calls.length > 0,
      8000 // polling can be slower
    );

    const paths: string[] = (indexer.reindexIncremental as ReturnType<typeof vi.fn>).mock.calls.flat(2);
    expect(paths).toContain("polled.md");
  });

  // -------------------------------------------------------------------------
  // F6: Post-start chokidar errors route to onError callback
  // -------------------------------------------------------------------------

  it("F6: onError callback is invoked for chokidar errors emitted after start", async () => {
    const errors: Error[] = [];
    watcher = new VaultWatcher(vaultRoot, indexer, {
      debounceMs: 50,
      stabilityThresholdMs: 0,
      onError: (err) => errors.push(err),
    });
    await watcher.start();

    // Emit a synthetic error event on the underlying chokidar watcher.
    // VaultWatcher now exposes a public `fsWatcher` getter for this purpose.
    const fsWatcher = watcher.fsWatcher;

    const testError = new Error("synthetic post-start chokidar error");
    (fsWatcher as import("events").EventEmitter).emit("error", testError);

    // Give the event loop a tick to route the error.
    await new Promise((r) => setTimeout(r, 50));

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBe(testError);
  });

  // -------------------------------------------------------------------------
  // Error resilience: reindexIncremental throws — process must not crash
  // -------------------------------------------------------------------------

  it("catches errors from reindexIncremental without crashing", async () => {
    (indexer.reindexIncremental as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("index failure")
    );

    watcher = new VaultWatcher(vaultRoot, indexer, { debounceMs: 50, stabilityThresholdMs: 0 });
    await watcher.start();
    await settleMs();

    writeFile(vaultRoot, "error-note.md");

    // The mock rejects; VaultWatcher must swallow it.
    // We simply wait a bit and confirm the watcher is still alive (stop() works).
    await new Promise((r) => setTimeout(r, 400));

    // No unhandled rejection — if we reach here, the test passes.
    await expect(watcher.stop()).resolves.toBeUndefined();
    // Prevent afterEach double-stop.
    watcher = undefined as unknown as VaultWatcher;
  });

  // -------------------------------------------------------------------------
  // stop() clears pending timers
  // -------------------------------------------------------------------------

  it("stop() clears pending debounce timers before they fire", async () => {
    watcher = new VaultWatcher(vaultRoot, indexer, { debounceMs: 500, stabilityThresholdMs: 0 });
    await watcher.start();
    await settleMs();

    writeFile(vaultRoot, "pending.md");

    // Stop immediately — before the 500 ms debounce fires.
    await watcher.stop();
    watcher = undefined as unknown as VaultWatcher;

    // Wait longer than debounce to confirm no call was made.
    await new Promise((r) => setTimeout(r, 700));

    expect((indexer.reindexIncremental as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });
});
