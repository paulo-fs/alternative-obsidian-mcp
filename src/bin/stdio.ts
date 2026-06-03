#!/usr/bin/env node
/**
 * stdio entrypoint (T070 / FR-23).
 *
 * Spawned by the host (Claude Code, Cursor, etc.) as a long-lived process.
 * STDOUT is the JSON-RPC channel — all diagnostic output goes to STDERR.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "../core/config.js";
import { VaultManager } from "../core/vaultManager.js";
import { buildServer } from "../mcp/server.js";

// ---------------------------------------------------------------------------
// Testable main
// ---------------------------------------------------------------------------

export async function main(opts?: { configPath?: string }): Promise<void> {
  const config = loadConfig(opts);
  const vaultManager = new VaultManager(config);

  const server = buildServer(vaultManager);
  const transport = new StdioServerTransport();

  // Graceful shutdown: close DB handles before exiting.
  const shutdown = () => {
    vaultManager.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  process.stderr.write("[obsidian-mcp] starting stdio transport\n");

  await server.connect(transport);
}

// ---------------------------------------------------------------------------
// Run when executed directly (not imported by tests)
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
