import * as path from "node:path";
import { watch as chokidarWatch } from "chokidar";
import type { FSWatcher } from "chokidar";
import type { Indexer } from "../index/indexer.js";

export interface WatcherOptions {
  usePolling?: boolean;
  debounceMs?: number;
  /** awaitWriteFinish stabilityThreshold in ms. Defaults to 300. Set to 0 to disable. */
  stabilityThresholdMs?: number;
  /**
   * F6: Called for chokidar errors that occur AFTER start() has resolved.
   * Before ready, errors reject the start() promise as before.
   * After ready, errors are routed here (and also logged to stderr).
   * If not provided, post-start errors are only logged.
   */
  onError?: (err: Error) => void;
}

const DEFAULT_DEBOUNCE_MS = 150;

/**
 * Directories and dotfiles to ignore when watching the vault.
 * Chokidar's `ignored` matcher runs against the full absolute path.
 */
const IGNORED_DIRS = [".obsidian", ".obsidian-mcp", ".git", "node_modules"];

/**
 * Returns true if the path should be ignored:
 *   - any path segment matches a known skip-dir, OR
 *   - any path segment starts with '.' (dotfile / dotdir).
 */
function isIgnoredPath(filePath: string): boolean {
  const segments = filePath.split(/[\\/]/);
  for (const seg of segments) {
    if (!seg) continue;
    if (seg.startsWith(".")) return true;
    if (IGNORED_DIRS.includes(seg)) return true;
  }
  return false;
}

export class VaultWatcher {
  private readonly vaultRoot: string;
  private readonly indexer: Indexer;
  private readonly debounceMs: number;
  private readonly usePolling: boolean;
  private readonly stabilityThresholdMs: number;
  private readonly onError?: (err: Error) => void;

  private _fsWatcher: FSWatcher | null = null;
  /** True once chokidar emits 'ready' — used to route post-start errors correctly. */
  private _ready = false;
  /** Paths pending a debounced reindex call. */
  private pendingPaths: Set<string> = new Set();
  /** Single debounce timer for the pending batch. */
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(vaultRoot: string, indexer: Indexer, opts?: WatcherOptions) {
    this.vaultRoot = vaultRoot;
    this.indexer = indexer;
    this.debounceMs = opts?.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.usePolling = opts?.usePolling ?? false;
    this.stabilityThresholdMs = opts?.stabilityThresholdMs ?? 300;
    this.onError = opts?.onError;
  }

  // Expose the underlying FSWatcher for testing (emit synthetic errors).
  get fsWatcher(): FSWatcher | null {
    return this._fsWatcher;
  }

  /**
   * Starts watching the vault. Resolves once chokidar emits 'ready'.
   */
  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const watcher = chokidarWatch(this.vaultRoot, {
        persistent: true,
        ignoreInitial: true,
        // Only follow symlinks within the vault.
        followSymlinks: false,
        usePolling: this.usePolling,
        // Guard against half-written files and atomic temp+rename patterns.
        // stabilityThresholdMs=0 disables awaitWriteFinish (useful in tests).
        awaitWriteFinish: this.stabilityThresholdMs > 0
          ? { stabilityThreshold: this.stabilityThresholdMs, pollInterval: 50 }
          : false,
        // Ignore dotfiles/dotdirs and explicit skip-dirs at any depth.
        ignored: isIgnoredPath,
      });

      watcher.on("ready", () => {
        this._ready = true;
        resolve();
      });

      /**
       * F6: Error routing.
       * Before ready → reject the start() promise (watcher didn't come up cleanly).
       * After ready  → route to onError callback (if provided) AND log to stderr.
       *               Calling reject() on a settled promise is a no-op per the spec,
       *               but we track _ready to make the intent explicit.
       */
      watcher.on("error", (err) => {
        if (!this._ready) {
          reject(err);
        } else {
          console.error("[VaultWatcher] chokidar error:", err);
          if (this.onError) {
            this.onError(err instanceof Error ? err : new Error(String(err)));
          }
        }
      });

      // Only react to .md files.
      const handleEvent = (_event: string, filePath: string) => {
        if (!filePath.endsWith(".md")) return;
        const relPath = path.relative(this.vaultRoot, filePath).split(path.sep).join("/");
        this.scheduleReindex(relPath);
      };

      watcher.on("add", (filePath) => handleEvent("add", filePath));
      watcher.on("change", (filePath) => handleEvent("change", filePath));
      watcher.on("unlink", (filePath) => handleEvent("unlink", filePath));

      this._fsWatcher = watcher;
    });
  }

  /**
   * Adds `relPath` to the pending set and resets the debounce timer.
   * After `debounceMs` of quiet, flushes the entire batch to reindexIncremental.
   */
  private scheduleReindex(relPath: string): void {
    this.pendingPaths.add(relPath);
    this.clearDebounceTimer();
    this.debounceTimer = setTimeout(() => {
      this.flush().catch((err) => {
        console.error("[VaultWatcher] unexpected error in flush:", err);
      });
    }, this.debounceMs);
  }

  /**
   * Drains pendingPaths and calls reindexIncremental with the batch.
   * Errors from the indexer are caught and logged — never propagated.
   */
  private async flush(): Promise<void> {
    if (this.pendingPaths.size === 0) return;
    const batch = Array.from(this.pendingPaths);
    this.pendingPaths.clear();
    try {
      await this.indexer.reindexIncremental(batch);
    } catch (err) {
      console.error("[VaultWatcher] reindexIncremental error:", err);
    }
  }

  private clearDebounceTimer(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  /**
   * Stops the watcher and clears any pending debounce timers.
   * Any buffered paths that haven't been flushed yet are discarded.
   */
  async stop(): Promise<void> {
    this.clearDebounceTimer();
    this.pendingPaths.clear();
    if (this._fsWatcher) {
      await this._fsWatcher.close();
      this._fsWatcher = null;
    }
  }
}
