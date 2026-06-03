/**
 * HTTP entrypoint — Streamable HTTP transport (T071).
 *
 * Security-critical module (AC-8 / NFR-4):
 *   - Every /mcp request MUST carry `Authorization: Bearer <token>`.
 *     Missing or wrong token → HTTP 401, NO MCP processing.
 *     Constant-time comparison (timingSafeEqual) prevents timing attacks.
 *   - Server binds to 127.0.0.1 ONLY. `0.0.0.0` is explicitly rejected.
 *   - main() refuses to start when http.enabled=false or token is absent.
 *
 * Per-request transport design:
 *   A single McpServer is created (shared across requests); each request
 *   gets its own StreamableHTTPServerTransport instance (stateless mode —
 *   sessionIdGenerator: undefined). This avoids state leakage between
 *   clients while reusing the registered tool handlers. The SDK's stateless
 *   mode is safe for request-scoped transports per the SDK examples.
 */

import { createServer } from "node:http";
import type { Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import express from "express";
import type { Express, Request, Response, NextFunction } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig } from "../core/config.js";
import { VaultManager } from "../core/vaultManager.js";
import { buildServer } from "../mcp/server.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type { VaultManager };

export interface HttpServerHandle {
  /** Actual bound port (useful when port 0 was requested). */
  port: number;
  /** Bound host address (from server.address()). Useful to assert 127.0.0.1. */
  address: string;
  /** Gracefully closes the HTTP server. */
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// createHttpApp — pure factory (no listen); testable in isolation
// ---------------------------------------------------------------------------

/**
 * Builds and returns an Express app with:
 *   - express.json() body parsing
 *   - Bearer auth middleware (constant-time compare)
 *   - POST /mcp → fresh McpServer+StreamableHTTPServerTransport per request (F1 fix)
 *
 * The caller is responsible for calling app.listen().
 */
export function createHttpApp(vaultManager: VaultManager, token: string): Express {
  const app = express();
  app.use(express.json());

  // Pre-compute the expected token buffer once for constant-time compare.
  const expectedBuf = Buffer.from(token, "utf8");

  /**
   * Bearer auth middleware (AC-8 / NFR-4).
   * Checks Authorization header on every request.
   * Uses timingSafeEqual to prevent timing-based token enumeration.
   */
  function bearerAuth(req: Request, res: Response, next: NextFunction): void {
    const authHeader = req.headers["authorization"];
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      res.status(401).json({ error: "Unauthorized: Bearer token required" });
      return;
    }

    const provided = authHeader.slice("Bearer ".length);
    if (!provided) {
      res.status(401).json({ error: "Unauthorized: empty token" });
      return;
    }

    const providedBuf = Buffer.from(provided, "utf8");

    // timingSafeEqual requires same-length buffers; pad to avoid length leaking.
    // If lengths differ, comparison will always fail but takes the same time path.
    const expected = Buffer.alloc(Math.max(expectedBuf.length, providedBuf.length));
    const actual = Buffer.alloc(expected.length);
    expectedBuf.copy(expected);
    providedBuf.copy(actual);

    if (!timingSafeEqual(expected, actual)) {
      res.status(401).json({ error: "Unauthorized: invalid token" });
      return;
    }

    next();
  }

  /**
   * F1 fix: per-request server+transport pair.
   *
   * The SDK's McpServer throws "Already connected to a transport" if connect()
   * is called on a server that already has a live connection. Under concurrent
   * requests a single shared server causes the second request to fail with 500.
   *
   * Fix: call buildServer() inside the handler so each request gets a fresh
   * McpServer (cheap — just registers handlers) and a fresh
   * StreamableHTTPServerTransport. vaultManager is shared (holds the cache).
   * Both are closed on response 'close' for GC.
   */
  app.post("/mcp", bearerAuth, async (req: Request, res: Response): Promise<void> => {
    // Fresh server per request — eliminates the "Already connected" race.
    const mcpServer = buildServer(vaultManager);
    const transport = new StreamableHTTPServerTransport({
      // Stateless mode: no session tracking, safe for short-lived request transports.
      sessionIdGenerator: undefined,
    });

    // Cleanup both server and transport when the HTTP response closes.
    res.on("close", () => {
      transport.close().catch(() => undefined);
      mcpServer.close().catch(() => undefined);
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  return app;
}

// ---------------------------------------------------------------------------
// startHttp — creates and starts the HTTP server
// ---------------------------------------------------------------------------

/**
 * All-interfaces host addresses that must be rejected (NFR-4 / F8).
 * Includes IPv4, canonical IPv6, and common expanded forms.
 */
const ALL_INTERFACES_HOSTS = new Set([
  "0.0.0.0",
  "::",
  "::0",
  "0:0:0:0:0:0:0:0",
]);

/**
 * Starts the HTTP server on 127.0.0.1 (never 0.0.0.0 or equivalent).
 *
 * Security (NFR-4): the host option allows overriding but rejects all known
 * all-interfaces addresses (IPv4 and IPv6 forms). Defaults to "127.0.0.1".
 */
export async function startHttp(
  vaultManager: VaultManager,
  opts: { port: number; token: string; host?: string }
): Promise<HttpServerHandle> {
  const host = opts.host ?? "127.0.0.1";

  // F8: Security guard — reject all known all-interfaces forms.
  if (ALL_INTERFACES_HOSTS.has(host)) {
    throw new Error(
      `HTTP server refuses to bind to ${host}. ` +
        "Binding to all interfaces is a security violation (NFR-4). Use 127.0.0.1."
    );
  }

  const app = createHttpApp(vaultManager, opts.token);
  const server: Server = createServer(app);

  return new Promise<HttpServerHandle>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, host, () => {
      server.removeListener("error", reject);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Unexpected server address format"));
        return;
      }

      // F3: expose the bound address so callers can assert 127.0.0.1 (not just port>0).
      const handle: HttpServerHandle = {
        port: addr.port,
        address: addr.address,
        close(): Promise<void> {
          return new Promise((res, rej) => {
            server.close((err) => (err ? rej(err) : res()));
          });
        },
      };
      resolve(handle);
    });
  });
}

// ---------------------------------------------------------------------------
// main — config-driven entrypoint
// ---------------------------------------------------------------------------

/**
 * Loads config and starts the HTTP server.
 * Throws clearly if http.enabled=false or token is missing.
 */
export async function main(opts?: { configPath?: string }): Promise<void> {
  const config = loadConfig(opts); // throws if file missing or token absent when enabled

  if (!config.http.enabled) {
    throw new Error(
      "Cannot start HTTP server: http.enabled is false in config. " +
        "Set http.enabled=true and configure a bearer token."
    );
  }

  // Extra safety: loadConfig already enforces this, but be explicit.
  if (!config.http.token) {
    throw new Error(
      "Cannot start HTTP server: no auth token configured. " +
        "Set http.token (or env:YOUR_VAR) to secure the server (NFR-4)."
    );
  }

  const vaultManager = new VaultManager(config);

  const handle = await startHttp(vaultManager, {
    port: config.http.port,
    token: config.http.token,
  });

  console.log(`obsidian-mcp HTTP server listening on 127.0.0.1:${handle.port}`);

  // Keep process alive until signal.
  const shutdown = async () => {
    await handle.close().catch(() => undefined);
    vaultManager.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

// ---------------------------------------------------------------------------
// CLI entry — run when invoked directly
// ---------------------------------------------------------------------------

// ESM: check if this module is the entry point
const isMain =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("http.ts") || process.argv[1].endsWith("http.js"));

if (isMain) {
  main().catch((err) => {
    console.error("Fatal:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
