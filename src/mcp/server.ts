/**
 * buildServer factory — creates and configures a McpServer instance (T060).
 *
 * Downstream tasks T061 / T070 / T071 depend on this exact signature:
 *   export function buildServer(vaultManager: VaultManager): McpServer
 *
 * The server registers all 15 tools via registerTools() and returns an unconnected
 * McpServer. The caller is responsible for connecting it to a transport.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { VaultManager } from "../core/vaultManager.js";
import { registerTools } from "./tools.js";
import { registerResources } from "./resources.js";

export type { VaultManager };

export function buildServer(vaultManager: VaultManager): McpServer {
  const server = new McpServer({
    name: "obsidian-mcp",
    version: "0.1.0",
  });

  registerTools(server, vaultManager);
  registerResources(server, vaultManager);

  return server;
}
